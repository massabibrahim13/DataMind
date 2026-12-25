// Pure Excel workbook analysis, region detection, merged/multi-row headers, hidden rows/cols,
// and formula-without-cache checks (FR-ING-005, FR-ING-006, DATA_INTEGRITY §3.7).
// SheetJS (`xlsx`) is injected by the caller (lazy-loaded only in ingest.worker.ts).
import { IngestError } from './errors';
import { excelSerialToIso, isExcelDateFormat, isExcelTimeOnlyFormat } from './excel-dates';
import { cleanHeaderText, normalizeColumnNames } from './names';
import type { ImportWarning, NeedsDecision, SheetRegion, SheetSummary } from './specs';

export interface XlsxCell {
  t?: string;
  v?: unknown;
  w?: string;
  z?: string;
  f?: string;
}

export interface XlsxRange {
  s: { r: number; c: number };
  e: { r: number; c: number };
}

export interface XlsxSheet {
  '!ref'?: string;
  '!merges'?: XlsxRange[];
  '!rows'?: Array<{ hidden?: boolean } | undefined>;
  '!cols'?: Array<{ hidden?: boolean } | undefined>;
  '!data'?: Array<Array<XlsxCell | undefined> | undefined>;
  [addr: string]: unknown;
}

export interface XlsxWorkbook {
  SheetNames: string[];
  Sheets: Record<string, XlsxSheet>;
  Workbook?: {
    Sheets?: Array<{ name?: string; Hidden?: number }>;
    WBProps?: { date1904?: boolean };
  };
  vbaraw?: unknown;
}

export interface XlsxApi {
  read(data: ArrayBuffer | Uint8Array, opts: Record<string, unknown>): XlsxWorkbook;
  utils: {
    decode_range(ref: string): XlsxRange;
    encode_range(range: XlsxRange): string;
    encode_col(col: number): string;
    encode_cell(cell: { r: number; c: number }): string;
  };
}

export interface ExcelColumnHint {
  readonly currencySymbol?: string;
  readonly isPercent?: boolean;
  readonly nativeExcelNumeric?: boolean;
}

export interface ExcelRegionExtraction {
  readonly sheetName: string;
  readonly region: SheetRegion;
  readonly date1904: boolean;
  readonly rawHeaders: string[];
  readonly headers: string[];
  readonly originalHeaders: string[];
  readonly columnHints: ExcelColumnHint[];
  readonly sampleRows: Array<Array<string | null>>;
  readonly stagingRows: Array<{
    readonly rowId: number;
    readonly srcRef: string;
    readonly values: Array<string | null>;
  }>;
  readonly warnings: ImportWarning[];
  readonly needsDecision: NeedsDecision[];
}

function getCell(ws: XlsxSheet, xlsx: XlsxApi, r: number, c: number): XlsxCell | undefined {
  const dense = ws['!data'];
  if (dense) return dense[r]?.[c];
  const addr = xlsx.utils.encode_cell({ r, c });
  return ws[addr] as XlsxCell | undefined;
}

function formatCellAsText(
  cell: XlsxCell | undefined,
  date1904: boolean,
): {
  text: string | null;
  formulaWithoutCache: boolean;
  currencySymbol?: string;
  isPercent?: boolean;
  isNativeNumeric?: boolean;
} {
  if (!cell) return { text: null, formulaWithoutCache: false };
  // Formula without cached value arrives in SheetJS as t:'e' or f without v (measured in M0).
  if (cell.f !== undefined && (cell.v === undefined || cell.v === null || cell.t === 'e')) {
    return { text: null, formulaWithoutCache: true };
  }
  if (cell.t === 'z' || cell.v === undefined || cell.v === null) {
    return { text: null, formulaWithoutCache: false };
  }
  if (cell.t === 'b') {
    return { text: cell.v ? 'true' : 'false', formulaWithoutCache: false };
  }
  if (cell.t === 'n' && typeof cell.v === 'number') {
    const numFmt = typeof cell.z === 'string' ? cell.z : undefined;
    if (isExcelDateFormat(numFmt) || isExcelTimeOnlyFormat(numFmt)) {
      const converted = excelSerialToIso(cell.v, date1904);
      if (converted) return { text: converted.iso, formulaWithoutCache: false };
    }
    const cleanFmt = numFmt ? numFmt.replace(/"[^"]*"/g, '').replace(/\[[^\]]*\]/g, '') : '';
    const curr = /[€$£¥]/.exec(cleanFmt)?.[0];
    const isPercent = cleanFmt.includes('%');
    return {
      text: String(cell.v),
      formulaWithoutCache: false,
      isNativeNumeric: true,
      ...(curr ? { currencySymbol: curr } : {}),
      ...(isPercent ? { isPercent: true } : {}),
    };
  }
  if (cell.t === 'e') {
    return { text: typeof cell.w === 'string' ? cell.w : null, formulaWithoutCache: false };
  }
  return { text: String(cell.v), formulaWithoutCache: false };
}

function cellHasContent(cell: XlsxCell | undefined): boolean {
  if (!cell) return false;
  if (cell.f !== undefined) return true;
  if (cell.t === 'z' || cell.v === undefined || cell.v === null) return false;
  return String(cell.v).trim().length > 0;
}

/**
 * Finds contiguous rectangular table regions separated by empty rows/columns on a worksheet.
 * Scans up to the full range for bounds, grouping connected non-empty components.
 */
export function detectSheetRegions(
  ws: XlsxSheet,
  xlsx: XlsxApi,
  sheetName: string,
  date1904: boolean,
): {
  readonly regions: SheetRegion[];
  readonly hasMergedDataCells: boolean;
  readonly hasHiddenRows: boolean;
  readonly hasHiddenCols: boolean;
  readonly hasFormulasWithoutCache: boolean;
} {
  const ref = ws['!ref'];
  if (!ref) {
    return {
      regions: [],
      hasMergedDataCells: false,
      hasHiddenRows: false,
      hasHiddenCols: false,
      hasFormulasWithoutCache: false,
    };
  }

  const full = xlsx.utils.decode_range(ref);
  const merges = ws['!merges'] ?? [];
  const hiddenRows = (ws['!rows'] ?? []).some((r) => Boolean(r?.hidden));
  const hiddenCols = (ws['!cols'] ?? []).some((c) => Boolean(c?.hidden));

  // Build row/col occupancy over the sheet (bounded to prevent scanning 1M empty Excel formatted rows).
  const maxScanRows = Math.min(full.e.r, full.s.r + 100_000);
  const maxScanCols = Math.min(full.e.c, full.s.c + 500);
  const rowNonEmpty = new Uint8Array(maxScanRows - full.s.r + 1);
  let hasFormulasWithoutCache = false;

  for (let r = full.s.r; r <= maxScanRows; r++) {
    for (let c = full.s.c; c <= maxScanCols; c++) {
      const cell = getCell(ws, xlsx, r, c);
      if (cell?.f !== undefined && (cell.v === undefined || cell.v === null || cell.t === 'e')) {
        hasFormulasWithoutCache = true;
      }
      if (cellHasContent(cell)) {
        rowNonEmpty[r - full.s.r] = 1;
      }
    }
  }

  // Group contiguous non-empty row bands (separated by >= 1 completely empty row).
  const bands: Array<{ sR: number; eR: number }> = [];
  let bandStart = -1;
  for (let r = full.s.r; r <= maxScanRows; r++) {
    const occupied = rowNonEmpty[r - full.s.r] === 1;
    if (occupied && bandStart === -1) bandStart = r;
    if (!occupied && bandStart !== -1) {
      bands.push({ sR: bandStart, eR: r - 1 });
      bandStart = -1;
    }
  }
  if (bandStart !== -1) bands.push({ sR: bandStart, eR: maxScanRows });

  const regions: SheetRegion[] = [];
  let regionIdx = 1;
  let hasMergedDataCells = false;

  for (const band of bands) {
    // Split band horizontally if there are blank separator columns inside the band.
    const colOccupied = new Uint8Array(maxScanCols - full.s.c + 1);
    for (let r = band.sR; r <= band.eR; r++) {
      for (let c = full.s.c; c <= maxScanCols; c++) {
        if (cellHasContent(getCell(ws, xlsx, r, c))) {
          colOccupied[c - full.s.c] = 1;
        }
      }
    }

    const colBlocks: Array<{ sC: number; eC: number }> = [];
    let cStart = -1;
    for (let c = full.s.c; c <= maxScanCols; c++) {
      if (colOccupied[c - full.s.c] === 1 && cStart === -1) cStart = c;
      if (colOccupied[c - full.s.c] === 0 && cStart !== -1) {
        colBlocks.push({ sC: cStart, eC: c - 1 });
        cStart = -1;
      }
    }
    if (cStart !== -1) colBlocks.push({ sC: cStart, eC: maxScanCols });

    for (const block of colBlocks) {
      // Tighten vertical bounds for this horizontal block, skipping single-cell banner titles above a wider table.
      let startRow = band.sR;
      const endRow = band.eR;
      const blockWidth = block.eC - block.sC + 1;

      while (startRow < endRow && blockWidth > 1) {
        let rowCount = 0;
        let nextRowCount = 0;
        for (let c = block.sC; c <= block.eC; c++) {
          if (cellHasContent(getCell(ws, xlsx, startRow, c))) rowCount += 1;
          if (cellHasContent(getCell(ws, xlsx, startRow + 1, c))) nextRowCount += 1;
        }
        // Check if this row is a single merged banner across the whole width or a single title cell above a wider header.
        const isFullWidthBanner = merges.some(
          (m) => m.s.r === startRow && m.e.r === startRow && m.s.c <= block.sC && m.e.c >= block.eC,
        );
        if (isFullWidthBanner || (rowCount <= 1 && nextRowCount > 1)) {
          startRow += 1;
        } else {
          break;
        }
      }

      // Detect multi-row header (e.g. merged category headers on startRow + leaf headers on startRow + 1).
      const headerRows = [startRow];
      const hasHeaderSubgroups = merges.some(
        (m) => m.s.r === startRow && m.e.r === startRow && m.e.c > m.s.c && m.s.c >= block.sC && m.e.c <= block.eC,
      );
      if (hasHeaderSubgroups && startRow + 1 <= endRow) {
        headerRows.push(startRow + 1);
      }

      const lastHeaderRow = headerRows[headerRows.length - 1] ?? startRow;
      const dataMerged = merges.some(
        (m) => m.e.r > lastHeaderRow && m.s.r <= endRow && m.s.c <= block.eC && m.e.c >= block.sC,
      );
      if (dataMerged) hasMergedDataCells = true;

      // Also check date1904 awareness on sample cells (used implicitly during extraction).
      void date1904;

      const regionRange: XlsxRange = {
        s: { r: startRow, c: block.sC },
        e: { r: endRow, c: block.eC },
      };
      const estimatedDataRows = Math.max(0, endRow - lastHeaderRow);

      regions.push({
        id: `${sheetName}:r${regionIdx}`,
        ref: xlsx.utils.encode_range(regionRange),
        startRow,
        endRow,
        startCol: block.sC,
        endCol: block.eC,
        headerRows,
        estimatedDataRows,
        confidence: dataMerged ? 'medium' : 'high',
      });
      regionIdx += 1;
    }
  }

  return {
    regions,
    hasMergedDataCells,
    hasHiddenRows: hiddenRows,
    hasHiddenCols: hiddenCols,
    hasFormulasWithoutCache,
  };
}

export function summarizeExcelWorkbook(
  wb: XlsxWorkbook,
  xlsx: XlsxApi,
): {
  readonly sheets: SheetSummary[];
  readonly date1904: boolean;
  readonly warnings: ImportWarning[];
} {
  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const metaList = wb.Workbook?.Sheets ?? [];
  const sheets: SheetSummary[] = [];
  const warnings: ImportWarning[] = [];

  for (let i = 0; i < wb.SheetNames.length; i++) {
    const name = wb.SheetNames[i] ?? `Sheet${i + 1}`;
    const ws = wb.Sheets[name];
    const hidden = Boolean(metaList[i]?.Hidden && metaList[i]?.Hidden !== 0);
    if (!ws) continue;

    const ref = ws['!ref'];
    const decoded = ref ? xlsx.utils.decode_range(ref) : null;
    const rowCountEstimate = decoded ? decoded.e.r - decoded.s.r + 1 : 0;
    const colCountEstimate = decoded ? decoded.e.c - decoded.s.c + 1 : 0;

    const analyzed = detectSheetRegions(ws, xlsx, name, date1904);
    if (analyzed.hasHiddenRows || analyzed.hasHiddenCols) {
      warnings.push({
        code: 'HIDDEN_ROWS_OR_COLS',
        severity: 'info',
        sheet: name,
        message: `Sheet "${name}" contains hidden rows or columns; their values are included in the import.`,
      });
    }
    if (analyzed.hasFormulasWithoutCache) {
      warnings.push({
        code: 'FORMULAS_WITHOUT_CACHE',
        severity: 'warning',
        sheet: name,
        message: `Sheet "${name}" has formula cells without cached values. DataMind never recalculates Excel formulas; those cells import as null.`,
      });
    }

    sheets.push({
      name,
      index: i,
      hidden,
      rowCountEstimate,
      colCountEstimate,
      ...(ref ? { ref } : {}),
      hasMergedDataCells: analyzed.hasMergedDataCells,
      hasHiddenRows: analyzed.hasHiddenRows,
      hasHiddenCols: analyzed.hasHiddenCols,
      hasFormulasWithoutCache: analyzed.hasFormulasWithoutCache,
      regions: analyzed.regions,
    });
  }

  return { sheets, date1904, warnings };
}

function resolveMergedValue(
  ws: XlsxSheet,
  xlsx: XlsxApi,
  r: number,
  c: number,
  merges: readonly XlsxRange[],
  date1904: boolean,
): {
  text: string | null;
  formulaWithoutCache: boolean;
  isMergedNonTopLeft: boolean;
  currencySymbol?: string;
  isPercent?: boolean;
  isNativeNumeric?: boolean;
} {
  for (const m of merges) {
    if (r >= m.s.r && r <= m.e.r && c >= m.s.c && c <= m.e.c) {
      const topLeft = formatCellAsText(getCell(ws, xlsx, m.s.r, m.s.c), date1904);
      return {
        ...topLeft,
        isMergedNonTopLeft: r !== m.s.r || c !== m.s.c,
      };
    }
  }
  return { ...formatCellAsText(getCell(ws, xlsx, r, c), date1904), isMergedNonTopLeft: false };
}

export function extractExcelRegion(
  wb: XlsxWorkbook,
  xlsx: XlsxApi,
  sheetName: string,
  region: SheetRegion,
  options: {
    readonly headerRows?: readonly number[];
    readonly mergedDataPolicy?: 'keep-top-left' | 'repeat';
    readonly decisions?: Readonly<Record<string, string>>;
    readonly sampleLimit?: number;
  } = {},
): ExcelRegionExtraction {
  const ws = wb.Sheets[sheetName];
  if (!ws) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: 'Worksheet not found',
      explanation: `Worksheet "${sheetName}" could not be found in this workbook.`,
      nextStep: 'Choose one of the available sheets and try again.',
    });
  }

  const date1904 = Boolean(wb.Workbook?.WBProps?.date1904);
  const merges = ws['!merges'] ?? [];
  const headerRows = options.headerRows !== undefined ? options.headerRows : region.headerRows;
  const lastHeaderRow = headerRows.length > 0 ? Math.max(...headerRows) : region.startRow - 1;

  // Build combined multi-row header strings (expanding merged header cells across their span).
  const rawHeaders: string[] = [];
  for (let c = region.startCol; c <= region.endCol; c++) {
    const parts: string[] = [];
    for (const hr of headerRows) {
      const cell = resolveMergedValue(ws, xlsx, hr, c, merges, date1904);
      const clean = cell.text ? cleanHeaderText(cell.text) : '';
      if (clean && parts[parts.length - 1] !== clean) parts.push(clean);
    }
    rawHeaders.push(parts.join(' - '));
  }

  const normalized = normalizeColumnNames(rawHeaders);
  const headers = normalized.map((n) => n.name);
  const originalHeaders = normalized.map((n) => n.originalHeader);

  const policyDecisionId = `merged_data_cells:${sheetName}`;
  const mergedPolicy =
    options.mergedDataPolicy ?? (options.decisions?.[policyDecisionId] === 'repeat' ? 'repeat' : 'keep-top-left');

  const warnings: ImportWarning[] = [];
  const needsDecision: NeedsDecision[] = [];

  const dataMer =
    headerRows.length > 0 &&
    merges.some(
      (m) => m.e.r > lastHeaderRow && m.s.r <= region.endRow && m.s.c <= region.endCol && m.e.c >= region.startCol,
    );
  if (dataMer && !options.decisions?.[policyDecisionId] && !options.mergedDataPolicy) {
    needsDecision.push({
      id: policyDecisionId,
      kind: 'merged_data_cells',
      sheet: sheetName,
      prompt: `Sheet "${sheetName}" contains merged data cells. Choose how merged spans below the header should be imported:`,
      options: [
        { value: 'keep-top-left', label: 'Keep value in top-left cell only (others null)' },
        { value: 'repeat', label: 'Repeat merged value into every cell in the span' },
      ],
      blocking: true,
    });
  }

  const colCount = region.endCol - region.startCol + 1;
  const colCurrency: Array<string | undefined> = Array.from({ length: colCount }, () => undefined);
  const colPercent: boolean[] = Array.from({ length: colCount }, () => false);
  const colNativeNumericCount: number[] = Array.from({ length: colCount }, () => 0);
  const colStringNonNullCount: number[] = Array.from({ length: colCount }, () => 0);
  const stagingRows: Array<{ rowId: number; srcRef: string; values: Array<string | null> }> = [];
  const sampleRows: Array<Array<string | null>> = [];
  const sampleLimit = options.sampleLimit ?? 150;
  let formulaNoCacheCount = 0;

  let rowOrdinal = 1;
  for (let r = lastHeaderRow + 1; r <= region.endRow; r++) {
    const values: Array<string | null> = [];
    let anyNonNull = false;

    for (let c = region.startCol; c <= region.endCol; c++) {
      const idx = c - region.startCol;
      const resolved = resolveMergedValue(ws, xlsx, r, c, merges, date1904);
      if (resolved.formulaWithoutCache) formulaNoCacheCount += 1;
      if (resolved.currencySymbol && !colCurrency[idx]) colCurrency[idx] = resolved.currencySymbol;
      if (resolved.isPercent) colPercent[idx] = true;

      let val = resolved.text;
      if (resolved.isMergedNonTopLeft && mergedPolicy === 'keep-top-left') {
        val = null;
      }
      if (val !== null && val.trim().length > 0) {
        anyNonNull = true;
        if (resolved.isNativeNumeric) {
          colNativeNumericCount[idx] = (colNativeNumericCount[idx] ?? 0) + 1;
        } else {
          colStringNonNullCount[idx] = (colStringNonNullCount[idx] ?? 0) + 1;
        }
      }
      values.push(val);
    }

    if (!anyNonNull) continue;

    const srcRef = `${sheetName}!${xlsx.utils.encode_cell({ r, c: region.startCol })}`;
    stagingRows.push({ rowId: rowOrdinal, srcRef, values });
    if (sampleRows.length < sampleLimit) sampleRows.push(values);
    rowOrdinal += 1;
  }

  const columnHints: ExcelColumnHint[] = Array.from({ length: colCount }, (_, idx) => ({
    ...(colCurrency[idx] ? { currencySymbol: colCurrency[idx] } : {}),
    ...(colPercent[idx] ? { isPercent: true } : {}),
    ...((colNativeNumericCount[idx] ?? 0) > 0 && (colStringNonNullCount[idx] ?? 0) === 0
      ? { nativeExcelNumeric: true }
      : {}),
  }));

  if (formulaNoCacheCount > 0) {
    warnings.push({
      code: 'FORMULAS_WITHOUT_CACHE',
      severity: 'warning',
      sheet: sheetName,
      message: `${formulaNoCacheCount} formula cell(s) in "${sheetName}" had no cached value and were imported as null.`,
    });
  }

  return {
    sheetName,
    region,
    date1904,
    rawHeaders,
    headers,
    originalHeaders,
    columnHints,
    sampleRows,
    stagingRows,
    warnings,
    needsDecision,
  };
}
