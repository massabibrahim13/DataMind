// End-to-end file inspection and ImportSpec proposal (FR-ING-001..010, FR-ING-017..018, DATA_INTEGRITY §3-4).
// SheetJS is injected via `loadXlsx` so only the ingest worker ever imports `xlsx`.
import { classifyCsvSize, classifyExcelSize, DATASET_LIMITS, formatMegabytes } from '../limits';
import { detectCsvDialect, estimateTotalCsvRows } from './csv-dialect';
import { decodeSampleBytes, detectEncoding } from './encoding';
import { IngestError } from './errors';
import { extractExcelRegion, summarizeExcelWorkbook, type XlsxApi, type XlsxWorkbook } from './excel';
import { containsEmbeddedNul, inferTextFormat, sniffFileContainer } from './format';
import { DEFAULT_NULL_TOKENS, inferImportColumns } from './inference';
import { suggestDatasetName } from './names';
import {
  type DetectionReport,
  DetectionReportSchema,
  type FileFormat,
  type ImportSpec,
  ImportSpecSchema,
  type ImportWarning,
  type NeedsDecision,
  type SheetRegion,
  type TextEncoding,
} from './specs';
import { readXlsxDimensionsCheap, readZipDirectory, validateZipEntries } from './zip';

const HEAD_SNIFF_BYTES = 65_536;
const CSV_SAMPLE_BYTES = 262_144;
const TEXT_ENCODER = new TextEncoder();

export interface DetectOverrides {
  readonly datasetName?: string;
  readonly delimiter?: string;
  readonly quote?: string;
  readonly encoding?: TextEncoding;
  readonly hasHeader?: boolean;
  readonly headerRowIndex?: number;
  readonly sheet?: string;
  readonly regionId?: string;
  readonly mergedDataPolicy?: 'keep-top-left' | 'repeat';
  readonly decisions?: Readonly<Record<string, string>>;
}

export interface DetectFileInput {
  readonly sourceId: string;
  readonly specId: string;
  readonly fileName: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly blob: Blob;
  readonly loadXlsx: () => Promise<XlsxApi>;
  readonly overrides?: DetectOverrides;
  readonly now?: string;
}

export interface DetectFileResult {
  readonly report: DetectionReport;
  readonly proposedSpec: ImportSpec;
}

function isExcelExtension(ext: string | undefined): boolean {
  return ext === 'xlsx' || ext === 'xlsm' || ext === 'xls';
}

function isTextExtension(ext: string | undefined): boolean {
  return ext === 'csv' || ext === 'tsv' || ext === 'txt';
}

function estimateConsumedSourceBytes(
  sampleText: string,
  consumedChars: number,
  encoding: TextEncoding,
  sampleBytesLen: number,
  bomLength: number,
): number {
  const prefix = sampleText.slice(0, consumedChars);
  if (encoding === 'utf-16le' || encoding === 'utf-16be') {
    return Math.min(sampleBytesLen, bomLength + prefix.length * 2);
  }
  if (encoding === 'iso-8859-1' || encoding === 'windows-1252') {
    return Math.min(sampleBytesLen, bomLength + prefix.length);
  }
  return Math.min(sampleBytesLen, bomLength + TEXT_ENCODER.encode(prefix).byteLength);
}

/**
 * Counts exact non-empty physical CSV records across the whole staged blob when a sample-based
 * row estimate approaches or exceeds the 1M comfortable / 5M large thresholds. Prevents boundary
 * misclassification when leading rows are slightly shorter/longer than the file average.
 */
async function countExactCsvDataRows(params: {
  readonly blob: Blob;
  readonly encoding: TextEncoding;
  readonly bomLength: number;
  readonly quote: string;
  readonly escape: string;
  readonly lineEnding: 'lf' | 'crlf' | 'cr' | 'mixed';
  readonly headerLinesToSkip: number;
}): Promise<number> {
  const { blob, encoding, bomLength, quote, escape: escapeChar, lineEnding, headerLinesToSkip } = params;
  const quoteCode = quote.length === 1 ? quote.charCodeAt(0) : -1;
  const escapeDiffersFromQuote = escapeChar.length === 1 && escapeChar !== quote;
  const escapeCode = escapeDiffersFromQuote ? escapeChar.charCodeAt(0) : -1;
  const countStandaloneCr = lineEnding === 'cr';

  const sliced = bomLength > 0 ? blob.slice(bomLength) : blob;
  const reader = sliced.stream().getReader();

  let records = 0;
  let inQuotes = false;
  let escaped = false;
  let hasNonWs = false;
  let pendingCr = false;

  const isMultiByte = encoding === 'utf-16le' || encoding === 'utf-16be';
  const decoder = isMultiByte ? new TextDecoder(encoding) : null;

  const feedCode = (code: number): void => {
    if (pendingCr) {
      pendingCr = false;
      if (code === 10) {
        if (!inQuotes) {
          if (hasNonWs) records += 1;
          hasNonWs = false;
        }
        return;
      }
      if (countStandaloneCr && !inQuotes) {
        if (hasNonWs) records += 1;
        hasNonWs = false;
      }
    }

    if (escaped) {
      escaped = false;
      hasNonWs = true;
      return;
    }
    if (escapeCode !== -1 && code === escapeCode && inQuotes) {
      escaped = true;
      hasNonWs = true;
      return;
    }
    if (quoteCode !== -1 && code === quoteCode) {
      inQuotes = !inQuotes;
      hasNonWs = true;
      return;
    }
    if (!inQuotes) {
      if (code === 13) {
        pendingCr = true;
        return;
      }
      if (code === 10) {
        if (hasNonWs) records += 1;
        hasNonWs = false;
        return;
      }
    }
    if (code !== 32 && code !== 9 && code !== 13 && code !== 10) {
      hasNonWs = true;
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (decoder) {
        const text = decoder.decode(value, { stream: true });
        for (let i = 0; i < text.length; i++) {
          feedCode(text.charCodeAt(i));
        }
      } else {
        for (let i = 0; i < value.length; i++) {
          feedCode(value[i] as number);
        }
      }
    }
    if (decoder) {
      const tail = decoder.decode();
      for (let i = 0; i < tail.length; i++) {
        feedCode(tail.charCodeAt(i));
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  if (hasNonWs) records += 1;
  return Math.max(0, records - headerLinesToSkip);
}

export async function detectAndProposeImport(input: DetectFileInput): Promise<DetectFileResult> {
  const now = input.now ?? new Date().toISOString();
  const headBytes = new Uint8Array(await input.blob.slice(0, Math.min(input.byteSize, HEAD_SNIFF_BYTES)).arrayBuffer());
  const container = sniffFileContainer(input.fileName, input.byteSize, headBytes);
  const decisions = input.overrides?.decisions ?? {};

  if (container.kind === 'text') {
    return detectTextFile(input, container.extensionFormat, headBytes, decisions, now);
  }
  return detectExcelFile(input, container.kind, container.extensionFormat, decisions, now);
}

async function detectTextFile(
  input: DetectFileInput,
  extensionFormat: string | undefined,
  headBytes: Uint8Array,
  decisions: Readonly<Record<string, string>>,
  now: string,
): Promise<DetectFileResult> {
  const byteLimitCheck = classifyCsvSize({ bytes: input.byteSize });
  if (!byteLimitCheck.accepted) {
    throw new IngestError({
      code: 'OVER_LIMIT',
      title: 'File exceeds the browser size limit',
      explanation: byteLimitCheck.reason ?? 'This text file exceeds the 400 MB import limit.',
      nextStep: 'Split or filter the file into smaller chunks before importing.',
    });
  }

  const detectedEnc = detectEncoding(headBytes);
  const activeEncoding =
    input.overrides?.encoding ?? (decisions.encoding as TextEncoding | undefined) ?? detectedEnc.encoding;

  const sampleSlice = new Uint8Array(
    await input.blob.slice(0, Math.min(input.byteSize, CSV_SAMPLE_BYTES)).arrayBuffer(),
  );
  if (!input.overrides?.encoding && activeEncoding === 'utf-8' && containsEmbeddedNul(sampleSlice)) {
    throw new IngestError({
      code: 'EMBEDDED_NUL',
      title: 'File contains binary NUL bytes',
      explanation: `"${input.fileName}" contains zero-byte (NUL) characters that are invalid in plain text or CSV files.`,
      nextStep: 'Verify the file is valid delimited text or re-export it as UTF-8 CSV.',
    });
  }

  const sampleText = decodeSampleBytes(sampleSlice, activeEncoding);
  if (sampleText.trim().length === 0) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'No data rows found',
      explanation: `"${input.fileName}" contains only whitespace or empty lines.`,
      nextStep: 'Check that the file has column headers and data rows before importing.',
    });
  }

  const dialectOverrides = {
    ...((input.overrides?.delimiter ?? decisions.delimiter)
      ? { delimiter: input.overrides?.delimiter ?? decisions.delimiter }
      : {}),
    ...(input.overrides?.quote !== undefined ? { quote: input.overrides.quote } : {}),
    ...(input.overrides?.hasHeader !== undefined
      ? { hasHeader: input.overrides.hasHeader }
      : decisions.header_row === 'no_header'
        ? { hasHeader: false }
        : decisions.header_row === 'has_header'
          ? { hasHeader: true }
          : {}),
    ...(input.overrides?.headerRowIndex !== undefined ? { headerRowIndex: input.overrides.headerRowIndex } : {}),
  };

  const { dialect, sample } = detectCsvDialect(sampleText, dialectOverrides);
  const detectedFormat = inferTextFormat(extensionFormat, dialect.delimiter);
  const extensionMismatch = isExcelExtension(extensionFormat);

  const warnings: ImportWarning[] = [];
  const needsDecision: NeedsDecision[] = [];

  if (extensionMismatch) {
    warnings.push({
      code: 'EXTENSION_MISMATCH',
      severity: 'warning',
      message: `File extension ".${extensionFormat}" suggests Excel, but its content is plain delimited text (${detectedFormat.toUpperCase()}). Importing using content format.`,
    });
  }

  if (sample.unterminatedQuote) {
    warnings.push({
      code: 'UNTERMINATED_QUOTE',
      severity: 'warning',
      message:
        'An unmatched quote was seen in the preview sample. Verify the delimiter and quote character before importing.',
    });
  }

  if (sample.lineEnding === 'mixed') {
    warnings.push({
      code: 'MIXED_LINE_ENDINGS',
      severity: 'info',
      message: 'Mixed CRLF and LF line endings were detected and will be normalized during import.',
    });
  }

  if (detectedEnc.confidence === 'low' && !input.overrides?.encoding && !decisions.encoding) {
    needsDecision.push({
      id: 'encoding',
      kind: 'encoding',
      prompt: `Text encoding for "${input.fileName}" is ambiguous between Windows-1252 and ISO-8859-1. Confirm encoding:`,
      options: [
        { value: 'windows-1252', label: 'Windows-1252 (most common Western European CSV)' },
        { value: 'iso-8859-1', label: 'ISO-8859-1 (Latin-1)' },
        { value: 'utf-8', label: 'UTF-8' },
      ],
      blocking: true,
    });
  }

  if (dialect.delimiterConfidence === 'low' && !input.overrides?.delimiter && !decisions.delimiter) {
    needsDecision.push({
      id: 'delimiter',
      kind: 'delimiter',
      prompt: 'Could not determine the column delimiter with high confidence. Choose how columns are separated:',
      options: [
        { value: ',', label: 'Comma (,)' },
        { value: ';', label: 'Semicolon (;)' },
        { value: '\t', label: 'Tab (\\t)' },
        { value: '|', label: 'Pipe (|)' },
      ],
      blocking: true,
    });
  }

  if (dialect.headerConfidence === 'low' && input.overrides?.hasHeader === undefined && !decisions.header_row) {
    needsDecision.push({
      id: 'header_row',
      kind: 'header_row',
      prompt: 'Uncertain whether the first row of data is column names or values. Confirm header behavior:',
      options: [
        { value: 'has_header', label: 'First row contains column headers' },
        { value: 'no_header', label: 'No header row (generate column_1, column_2, ...)' },
      ],
      blocking: true,
    });
  }

  const nonEmptyRows = sample.rows.filter((r) => r.some((cell) => cell.trim().length > 0));
  if (nonEmptyRows.length === 0) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'No data rows found',
      explanation: `"${input.fileName}" has no non-empty rows after parsing.`,
      nextStep: 'Check the delimiter setting or choose a file with tabular data.',
    });
  }

  // Locate header position in sample.rows
  const rawHeaderRow = dialect.hasHeader ? (sample.rows[dialect.headerRowIndex] ?? []) : [];
  const dataStartIndex = dialect.hasHeader ? dialect.headerRowIndex + 1 : dialect.headerRowIndex;
  const dataRows = sample.rows.slice(dataStartIndex).filter((r) => r.some((cell) => cell.trim().length > 0));

  let targetColCount = rawHeaderRow.length;
  if (!dialect.hasHeader || targetColCount === 0) {
    const colCounts = new Map<number, number>();
    for (const r of dataRows.slice(0, 50)) {
      colCounts.set(r.length, (colCounts.get(r.length) ?? 0) + 1);
    }
    let bestCount = 0;
    for (const [len, freq] of colCounts) {
      if (freq > bestCount) {
        bestCount = freq;
        targetColCount = len;
      }
    }
    if (targetColCount === 0) targetColCount = 1;
  }

  const rawHeaders = dialect.hasHeader
    ? Array.from({ length: targetColCount }, (_, i) => rawHeaderRow[i] ?? '')
    : Array.from({ length: targetColCount }, (_, i) => `column_${i + 1}`);

  const previewRows = dataRows
    .slice(0, 100)
    .map((r) => Array.from({ length: targetColCount }, (_, i) => (i < r.length ? (r[i] ?? null) : null)));

  const consumedBytes = estimateConsumedSourceBytes(
    sampleText,
    sample.consumedChars,
    activeEncoding,
    sampleSlice.byteLength,
    detectedEnc.bomLength,
  );
  const totalSampleRows = Math.max(1, sample.rows.length - dataStartIndex);
  let estimatedRowCount = Math.max(
    dataRows.length,
    estimateTotalCsvRows(input.byteSize, Math.max(1, consumedBytes), totalSampleRows),
  );
  const estimatedColumnCount = rawHeaders.length;
  if (
    input.blob.size === input.byteSize &&
    (estimatedRowCount >= 750_000 ||
      estimatedRowCount * estimatedColumnCount >= 45_000_000 ||
      input.byteSize >= 50_000_000)
  ) {
    estimatedRowCount = Math.max(
      dataRows.length,
      await countExactCsvDataRows({
        blob: input.blob,
        encoding: activeEncoding,
        bomLength: detectedEnc.bomLength,
        quote: dialect.quote,
        escape: dialect.escape,
        lineEnding: dialect.lineEnding,
        headerLinesToSkip: dialect.hasHeader ? dialect.headerRowIndex + 1 : 0,
      }),
    );
  }
  const estimatedCells = estimatedRowCount * estimatedColumnCount;

  const sizeCheck = classifyCsvSize({
    bytes: input.byteSize,
    rows: estimatedRowCount,
    cells: estimatedCells,
  });
  if (!sizeCheck.accepted) {
    throw new IngestError({
      code: 'OVER_LIMIT',
      title: 'Dataset exceeds browser limits',
      explanation: sizeCheck.reason ?? 'This dataset exceeds the supported row or cell limits.',
      nextStep: 'Filter rows or columns before importing.',
    });
  }

  const tier = sizeCheck.tier ?? 'comfortable';
  if (tier === 'large') {
    warnings.push({
      code: 'LARGE_TIER',
      severity: 'info',
      message: `Large file tier (${formatMegabytes(input.byteSize)}, ~${estimatedRowCount.toLocaleString('en-US')} rows). Import and indexing will take longer than small files.`,
    });
  }

  const inferred = inferImportColumns(rawHeaders, previewRows, decisions);
  warnings.push(...inferred.warnings);
  needsDecision.push(...inferred.needsDecision);

  const report = DetectionReportSchema.parse({
    specVersion: 1,
    sourceId: input.sourceId,
    fileName: input.fileName,
    byteSize: input.byteSize,
    sha256: input.sha256,
    detectedFormat,
    extensionFormat,
    extensionMismatch,
    tier,
    encoding: activeEncoding,
    encodingConfidence: input.overrides?.encoding ? 'high' : detectedEnc.confidence,
    bom: detectedEnc.bom,
    dialect,
    needsDecision,
    warnings,
    proposedColumns: inferred.columns,
    previewRows: previewRows.slice(0, 50),
    estimatedRowCount,
    estimatedColumnCount,
    srcRefKind: dialect.hasHeader || sample.hasMultilineQuotes ? 'record' : 'line',
  });

  const proposedSpec = ImportSpecSchema.parse({
    specVersion: 1,
    id: input.specId,
    sourceId: input.sourceId,
    datasetName: input.overrides?.datasetName ?? suggestDatasetName(input.fileName),
    format: detectedFormat,
    encoding: activeEncoding,
    dialect,
    headerRows: dialect.hasHeader ? [dialect.headerRowIndex] : [],
    columns: inferred.columns,
    nullTokens: [...DEFAULT_NULL_TOKENS],
    applyNullTokens: true,
    mergedDataPolicy: 'keep-top-left',
    decisions,
    largeFileConfirmed: tier === 'comfortable',
    createdAt: now,
  });

  return { report, proposedSpec };
}

async function detectExcelFile(
  input: DetectFileInput,
  kind: 'zip' | 'ole2',
  extensionFormat: string | undefined,
  decisions: Readonly<Record<string, string>>,
  now: string,
): Promise<DetectFileResult> {
  const byteLimitCheck = classifyExcelSize({ bytes: input.byteSize });
  if (!byteLimitCheck.accepted) {
    throw new IngestError({
      code: 'OVER_LIMIT',
      title: 'Workbook exceeds the 100 MB limit',
      explanation: byteLimitCheck.reason ?? 'This Excel workbook is over the 100 MB limit.',
      nextStep: 'Export the needed sheet to CSV (up to 400 MB) or split the workbook before importing.',
    });
  }

  let hasMacros = false;
  let cheapDims: Awaited<ReturnType<typeof readXlsxDimensionsCheap>> = [];

  if (kind === 'zip') {
    const entries = await readZipDirectory(input.blob);
    const precheck = validateZipEntries(entries);
    hasMacros = precheck.hasMacros;

    // U7: cheap pre-parse of <dimension ref="..."> before calling SheetJS.
    cheapDims = await readXlsxDimensionsCheap(input.blob, entries);
    const requestedSheet = input.overrides?.sheet ?? decisions.sheet_selection;
    const requestedCheap = requestedSheet ? cheapDims.find((d) => d.sheetName === requestedSheet) : undefined;

    if (requestedCheap && requestedCheap.cells > DATASET_LIMITS.excel.large.maxCells) {
      const check = classifyExcelSize({ bytes: input.byteSize, cells: requestedCheap.cells });
      throw new IngestError({
        code: 'OVER_LIMIT',
        title: 'Sheet exceeds the 8,000,000-cell limit',
        explanation:
          check.reason ??
          `Sheet "${requestedCheap.sheetName}" reports ${requestedCheap.cells.toLocaleString('en-US')} cells, above the 8,000,000-cell limit.`,
        nextStep: 'Export this sheet to CSV or reduce the used range in Excel before importing.',
      });
    }

    const activeCheapSheets = cheapDims.filter((d) => d.cells > 0 || !d.hidden);
    if (activeCheapSheets.length > 0 && activeCheapSheets.every((d) => d.cells > DATASET_LIMITS.excel.large.maxCells)) {
      const largest = activeCheapSheets[0];
      const check = classifyExcelSize({ bytes: input.byteSize, cells: largest?.cells ?? 0 });
      throw new IngestError({
        code: 'OVER_LIMIT',
        title: 'Workbook exceeds the 8,000,000-cell limit',
        explanation:
          check.reason ?? 'Every sheet in this workbook exceeds the 8,000,000-cell limit for browser Excel parsing.',
        nextStep: 'Export the needed sheet to CSV (up to 400 MB) and import that CSV file instead.',
      });
    }
  }

  // Lazy-load SheetJS only after all pre-checks and <dimension> limits pass.
  const xlsx = await input.loadXlsx();

  // If workbook has an unpicked sheet > 8M cells while user picked or defaulted to a safe sheet,
  // limit SheetJS parsing to safe sheets so SheetJS does not allocate huge dense arrays for an oversized sheet.
  const oversizedSheetNames = new Set(
    cheapDims.filter((d) => d.cells > DATASET_LIMITS.excel.large.maxCells).map((d) => d.sheetName),
  );
  const safeSheetSubset =
    oversizedSheetNames.size > 0
      ? cheapDims.filter((d) => !oversizedSheetNames.has(d.sheetName)).map((d) => d.sheetName)
      : undefined;

  const fileBytes = new Uint8Array(await input.blob.arrayBuffer());
  let wb: XlsxWorkbook;
  try {
    wb = xlsx.read(fileBytes, {
      type: 'array',
      dense: true,
      cellNF: true,
      cellFormula: true,
      cellStyles: true,
      bookVBA: false,
      cellDates: false,
      ...(safeSheetSubset && safeSheetSubset.length > 0 ? { sheets: safeSheetSubset } : {}),
    });
  } catch (error) {
    throw new IngestError(
      {
        code: 'CORRUPT_FILE',
        title: 'Could not read Excel workbook',
        explanation: `"${input.fileName}" appears corrupted or uses an unsupported Excel variant.`,
        nextStep: 'Open and re-save the workbook as a standard XLSX file, or export the sheet as CSV.',
        technicalDetails: error instanceof Error ? error.message : String(error),
      },
      { cause: error },
    );
  }

  hasMacros = hasMacros || Boolean(wb.vbaraw);
  const detectedFormat: FileFormat =
    kind === 'ole2' ? 'xls' : hasMacros || extensionFormat === 'xlsm' ? 'xlsm' : 'xlsx';
  const extensionMismatch =
    isTextExtension(extensionFormat) ||
    (kind === 'ole2' && extensionFormat !== undefined && extensionFormat !== 'xls') ||
    (kind === 'zip' && extensionFormat === 'xls');

  const summary = summarizeExcelWorkbook(wb, xlsx);
  const warnings: ImportWarning[] = [...summary.warnings];
  const needsDecision: NeedsDecision[] = [];

  if (extensionMismatch) {
    warnings.push({
      code: 'EXTENSION_MISMATCH',
      severity: 'warning',
      message: `File extension ".${extensionFormat}" does not match the Excel ${detectedFormat.toUpperCase()} file container. Importing using content format.`,
    });
  }

  if (oversizedSheetNames.size > 0) {
    warnings.push({
      code: 'OVERSIZED_SHEET_SKIPPED',
      severity: 'warning',
      message: `Skipped oversized sheet(s) exceeding 8,000,000 cells (${[...oversizedSheetNames].join(', ')}). Export large sheets to CSV to import them.`,
    });
  }

  if (detectedFormat === 'xlsm' || hasMacros) {
    warnings.push({
      code: 'MACROS_IGNORED',
      severity: 'info',
      message: 'Macros in this workbook are ignored and never executed. Only cached cell values are imported.',
    });
  }

  const sheetsWithRegions = summary.sheets.filter((s) => s.regions.length > 0);
  if (sheetsWithRegions.length === 0) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'No tabular data found in workbook',
      explanation: `"${input.fileName}" does not contain any non-empty tables in its worksheets.`,
      nextStep: 'Verify that at least one worksheet contains headers and data rows.',
    });
  }

  const chosenSheetName =
    input.overrides?.sheet ??
    decisions.sheet_selection ??
    (sheetsWithRegions.find((s) => !s.hidden) ?? sheetsWithRegions[0])?.name ??
    '';

  const sheetMeta = summary.sheets.find((s) => s.name === chosenSheetName);
  if (!sheetMeta || sheetMeta.regions.length === 0) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'Selected worksheet has no data',
      explanation: `Worksheet "${chosenSheetName}" is empty or has no detected table region.`,
      nextStep: 'Choose another worksheet in the workbook.',
    });
  }

  if (sheetsWithRegions.length > 1 && !input.overrides?.sheet && !decisions.sheet_selection) {
    needsDecision.push({
      id: 'sheet_selection',
      kind: 'sheet_selection',
      sheet: chosenSheetName,
      prompt: `This workbook has ${sheetsWithRegions.length} non-empty sheets. Confirm which worksheet to import (one table per import):`,
      options: sheetsWithRegions.map((s) => ({
        value: s.name,
        label: `${s.name}${s.hidden ? ' (hidden)' : ''} (~${s.rowCountEstimate.toLocaleString('en-US')} rows)`,
      })),
      blocking: true,
    });
  }

  const firstRegion = sheetMeta.regions[0];
  if (!firstRegion) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'Selected worksheet has no data',
      explanation: `Worksheet "${chosenSheetName}" is empty or has no detected table region.`,
      nextStep: 'Choose another worksheet in the workbook.',
    });
  }
  const largestRegion = sheetMeta.regions.reduce<SheetRegion>(
    (best, r) =>
      r.estimatedDataRows * (r.endCol - r.startCol + 1) > best.estimatedDataRows * (best.endCol - best.startCol + 1)
        ? r
        : best,
    firstRegion,
  );
  const selectedRegion =
    (input.overrides?.regionId ? sheetMeta.regions.find((r) => r.id === input.overrides?.regionId) : undefined) ??
    largestRegion;

  if (sheetMeta.regions.length > 1) {
    warnings.push({
      code: 'MULTIPLE_REGIONS_FOUND',
      severity: 'info',
      sheet: chosenSheetName,
      message: `Detected ${sheetMeta.regions.length} separate table regions on "${chosenSheetName}". Currently targeting region ${selectedRegion.ref}.`,
    });
  }

  const wantsNoHeader = input.overrides?.hasHeader === false || decisions.header_row === 'no_header';
  const resolvedHeaderRows: readonly number[] = wantsNoHeader
    ? []
    : input.overrides?.headerRowIndex !== undefined
      ? [input.overrides.headerRowIndex]
      : selectedRegion.headerRows;
  const headerRowOptions = { headerRows: resolvedHeaderRows };
  const mergedPolicyOptions =
    input.overrides?.mergedDataPolicy !== undefined ? { mergedDataPolicy: input.overrides.mergedDataPolicy } : {};

  const extraction = extractExcelRegion(wb, xlsx, chosenSheetName, selectedRegion, {
    ...headerRowOptions,
    ...mergedPolicyOptions,
    decisions,
    sampleLimit: 120,
  });

  const colCount = extraction.headers.length;
  const rowCount = extraction.stagingRows.length;
  const totalCells = Math.max(
    rowCount * colCount,
    selectedRegion.estimatedDataRows * (selectedRegion.endCol - selectedRegion.startCol + 1),
  );
  const sizeCheck = classifyExcelSize({ bytes: input.byteSize, cells: totalCells });
  if (!sizeCheck.accepted) {
    throw new IngestError({
      code: 'OVER_LIMIT',
      title: 'Sheet exceeds browser Excel limits',
      explanation: sizeCheck.reason ?? 'This worksheet exceeds the 8,000,000-cell Excel limit.',
      nextStep: 'Export this sheet to CSV and import the CSV file instead.',
    });
  }

  const tier = sizeCheck.tier ?? 'comfortable';
  if (tier === 'large') {
    warnings.push({
      code: 'LARGE_TIER',
      severity: 'info',
      sheet: chosenSheetName,
      message: `Large Excel tier (${formatMegabytes(input.byteSize)}, ${totalCells.toLocaleString('en-US')} cells).`,
    });
  }

  const inferred = inferImportColumns(extraction.rawHeaders, extraction.sampleRows, decisions, extraction.columnHints);
  // Keep originalHeader synchronized with workbook raw headers
  const proposedColumns = inferred.columns.map((c, idx) => ({
    ...c,
    originalHeader: extraction.originalHeaders[idx] ?? c.originalHeader,
  }));

  warnings.push(...extraction.warnings, ...inferred.warnings);
  needsDecision.push(...extraction.needsDecision, ...inferred.needsDecision);

  const report = DetectionReportSchema.parse({
    specVersion: 1,
    sourceId: input.sourceId,
    fileName: input.fileName,
    byteSize: input.byteSize,
    sha256: input.sha256,
    detectedFormat,
    extensionFormat,
    extensionMismatch,
    tier,
    sheets: summary.sheets,
    selectedSheet: chosenSheetName,
    selectedRegionId: selectedRegion.id,
    date1904: summary.date1904,
    hasMacros,
    hasFormulasWithoutCache: summary.sheets.some((s) => s.hasFormulasWithoutCache),
    needsDecision,
    warnings,
    proposedColumns,
    previewRows: extraction.sampleRows.slice(0, 50),
    estimatedRowCount: rowCount,
    estimatedColumnCount: colCount,
    srcRefKind: 'cell',
  });

  const proposedSpec = ImportSpecSchema.parse({
    specVersion: 1,
    id: input.specId,
    sourceId: input.sourceId,
    datasetName:
      input.overrides?.datasetName ??
      suggestDatasetName(input.fileName, sheetsWithRegions.length > 1 ? chosenSheetName : undefined),
    format: detectedFormat,
    sheet: chosenSheetName,
    region: selectedRegion,
    date1904: summary.date1904,
    headerRows: resolvedHeaderRows,
    columns: proposedColumns,
    nullTokens: [...DEFAULT_NULL_TOKENS],
    applyNullTokens: true,
    mergedDataPolicy:
      input.overrides?.mergedDataPolicy ??
      (decisions[`merged_data_cells:${chosenSheetName}`] === 'repeat' ? 'repeat' : 'keep-top-left'),
    decisions,
    largeFileConfirmed: tier === 'comfortable',
    createdAt: now,
  });

  return { report, proposedSpec };
}
