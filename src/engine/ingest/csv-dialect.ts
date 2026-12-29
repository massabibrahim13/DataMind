// CSV/TSV/TXT sampling tokenizer and dialect detector (FR-ING-004, FR-ING-018).
// Framework-free: pure TypeScript.
import type { Confidence, CsvDialect } from './specs';

export const CANDIDATE_DELIMITERS = [',', ';', '\t', '|'] as const;

export interface ParsedSample {
  readonly rows: readonly string[][];
  readonly hasMultilineQuotes: boolean;
  readonly lineEnding: 'lf' | 'crlf' | 'cr' | 'mixed';
  readonly unterminatedQuote: boolean;
  readonly consumedChars: number;
}

export function detectLineEnding(text: string): 'lf' | 'crlf' | 'cr' | 'mixed' {
  let crlf = 0;
  let lfOnly = 0;
  let crOnly = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r') {
      if (text[i + 1] === '\n') {
        crlf += 1;
        i += 1;
      } else {
        crOnly += 1;
      }
    } else if (ch === '\n') {
      lfOnly += 1;
    }
  }
  const kinds = (crlf > 0 ? 1 : 0) + (lfOnly > 0 ? 1 : 0) + (crOnly > 0 ? 1 : 0);
  if (kinds > 1) return 'mixed';
  if (crlf > 0) return 'crlf';
  if (crOnly > 0) return 'cr';
  return 'lf';
}

/** RFC-4180 aware sampling CSV tokenizer that handles embedded delimiters, escaped quotes and quoted newlines. */
export function parseDelimitedSample(text: string, delimiter: string, quote = '"', maxRecords = 200): ParsedSample {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let hasMultilineQuotes = false;
  const lineEnding = detectLineEnding(text);

  let i = 0;
  while (i < text.length && rows.length < maxRecords) {
    const ch = text[i] ?? '';

    if (inQuotes) {
      if (quote && ch === quote) {
        if (text[i + 1] === quote) {
          field += quote;
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        continue;
      }
      if (ch === '\n' || ch === '\r') hasMultilineQuotes = true;
      field += ch;
      i += 1;
      continue;
    }

    if (quote && ch === quote && field.length === 0) {
      inQuotes = true;
      i += 1;
      continue;
    }

    if (ch === delimiter) {
      row.push(field);
      field = '';
      i += 1;
      continue;
    }

    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }

    if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
      continue;
    }

    field += ch;
    i += 1;
  }

  if ((field.length > 0 || row.length > 0) && rows.length < maxRecords) {
    row.push(field);
    rows.push(row);
  }

  return {
    rows,
    hasMultilineQuotes,
    lineEnding,
    unterminatedQuote: inQuotes,
    consumedChars: i,
  };
}

function isRowEmpty(row: readonly string[]): boolean {
  return row.every((cell) => cell.trim().length === 0);
}

function looksNumericOrDateOrBool(cell: string): boolean {
  const s = cell.trim();
  if (!s) return false;
  if (/^(true|false|yes|no)$/i.test(s)) return true;
  if (/^[+-]?(\d[\d,.\s]*|\(\d[\d,.]*\))%?$/.test(s)) return true;
  if (/^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(s) || /^\d{1,2}[-/]\d{1,2}[-/]\d{2,4}/.test(s)) return true;
  return false;
}

function detectHeaderPosition(rows: readonly (readonly string[])[]): {
  readonly leadingSkipRows: number;
  readonly headerRowIndex: number;
  readonly hasHeader: boolean;
  readonly headerConfidence: Confidence;
} {
  // Find first contiguous block of rows matching the modal column count >= 2 (or >= 1 for single-col files).
  const nonEmptyIndices: number[] = [];
  const counts = new Map<number, number>();
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || isRowEmpty(r)) continue;
    nonEmptyIndices.push(i);
    if (i >= 2) {
      counts.set(r.length, (counts.get(r.length) ?? 0) + 1);
    } else {
      counts.set(r.length, (counts.get(r.length) ?? 0) + 0.5);
    }
  }

  if (nonEmptyIndices.length === 0) {
    return { leadingSkipRows: 0, headerRowIndex: 0, hasHeader: true, headerConfidence: 'low' };
  }

  let modalCols = 1;
  let bestWeight = -1;
  for (const [cols, weight] of counts) {
    if (cols > 1 && weight > bestWeight) {
      bestWeight = weight;
      modalCols = cols;
    }
  }
  if (bestWeight < 0) {
    modalCols = rows[nonEmptyIndices[0] ?? 0]?.length ?? 1;
  }

  // Locate start of the main rectangular block (skip leading blank/title/metadata rows whose length != modalCols).
  let tableStart = nonEmptyIndices[0] ?? 0;
  for (let idx = 0; idx < nonEmptyIndices.length; idx++) {
    const rIdx = nonEmptyIndices[idx] ?? 0;
    const row = rows[rIdx] ?? [];
    if (row.length === modalCols) {
      // Check if this row looks like a title banner (1 populated cell and rest empty) followed by a full row.
      const nonBlankCells = row.filter((c) => c.trim().length > 0).length;
      const nextIdx = nonEmptyIndices[idx + 1];
      const nextRow = nextIdx !== undefined ? rows[nextIdx] : undefined;
      if (modalCols > 1 && nonBlankCells <= 1 && nextRow && nextRow.length === modalCols) {
        continue;
      }
      tableStart = rIdx;
      break;
    }
  }

  const candidateRow = rows[tableStart] ?? [];
  const dataRows = rows
    .slice(tableStart + 1)
    .filter((r) => !isRowEmpty(r) && (modalCols === 1 || r.length === modalCols));

  if (dataRows.length === 0) {
    return {
      leadingSkipRows: tableStart,
      headerRowIndex: tableStart,
      hasHeader: true,
      headerConfidence: 'low',
    };
  }

  // Score whether candidateRow looks like column headers vs a first data row.
  const candNonEmpty = candidateRow.filter((c) => c.trim().length > 0);
  const candNumericCount = candNonEmpty.filter(looksNumericOrDateOrBool).length;
  const candUniqueCount = new Set(candNonEmpty.map((c) => c.trim().toLowerCase())).size;

  const dataNumericCols = candidateRow.map((_, colIdx) => {
    const vals = dataRows.map((r) => r[colIdx] ?? '').filter((v) => v.trim().length > 0);
    if (vals.length === 0) return false;
    const numRatio = vals.filter(looksNumericOrDateOrBool).length / vals.length;
    return numRatio >= 0.7;
  });
  const anyDataNumericCol = dataNumericCols.some(Boolean);

  if (candNumericCount === 0 && candUniqueCount === candNonEmpty.length && candNonEmpty.length > 0) {
    // All text unique header candidates; strongest signal if later rows have numeric/date columns.
    return {
      leadingSkipRows: tableStart,
      headerRowIndex: tableStart,
      hasHeader: true,
      headerConfidence: anyDataNumericCol ? 'high' : 'medium',
    };
  }

  if (candNumericCount >= Math.max(1, Math.ceil(candNonEmpty.length * 0.5))) {
    // First row has numeric/date values matching data rows -> likely headerless file.
    return {
      leadingSkipRows: tableStart,
      headerRowIndex: tableStart,
      hasHeader: false,
      headerConfidence: 'medium',
    };
  }

  return {
    leadingSkipRows: tableStart,
    headerRowIndex: tableStart,
    hasHeader: true,
    headerConfidence: 'low',
  };
}

export interface DialectDetectionResult {
  readonly dialect: CsvDialect;
  readonly sample: ParsedSample;
}

export function detectCsvDialect(
  sampleText: string,
  overrides?: {
    readonly delimiter?: string;
    readonly quote?: string;
    readonly hasHeader?: boolean;
    readonly headerRowIndex?: number;
  },
): DialectDetectionResult {
  const quote = overrides?.quote ?? '"';

  if (overrides?.delimiter) {
    const sample = parseDelimitedSample(sampleText, overrides.delimiter, quote, 200);
    const detectedHeader = detectHeaderPosition(sample.rows);
    const headerRowIndex = overrides.headerRowIndex ?? detectedHeader.headerRowIndex;
    return {
      sample,
      dialect: {
        delimiter: overrides.delimiter,
        delimiterConfidence: 'high',
        quote,
        escape: quote,
        hasHeader: overrides.hasHeader ?? detectedHeader.hasHeader,
        headerConfidence: overrides.hasHeader !== undefined ? 'high' : detectedHeader.headerConfidence,
        headerRowIndex,
        leadingSkipRows: headerRowIndex,
        lineEnding: sample.lineEnding,
      },
    };
  }

  const scored = CANDIDATE_DELIMITERS.map((delim) => {
    const parsed = parseDelimitedSample(sampleText, delim, quote, 120);
    const header = detectHeaderPosition(parsed.rows);
    const tableRows = parsed.rows.slice(header.headerRowIndex).filter((r) => !isRowEmpty(r));
    if (tableRows.length === 0) {
      return { delim, parsed, header, score: -1, modalCols: 1, consistency: 0 };
    }

    const colFreq = new Map<number, number>();
    for (const r of tableRows) {
      colFreq.set(r.length, (colFreq.get(r.length) ?? 0) + 1);
    }
    let modalCols = 1;
    let modalCount = 0;
    for (const [cols, count] of colFreq) {
      if (count > modalCount || (count === modalCount && cols > modalCols)) {
        modalCols = cols;
        modalCount = count;
      }
    }

    const consistency = modalCount / tableRows.length;
    // Favor multi-column consistent tables cleanly; single-column gets baseline 0 score.
    const score = modalCols > 1 ? consistency * 100 + Math.min(modalCols, 20) * 0.5 : 0;
    return { delim, parsed, header, score, modalCols, consistency };
  });

  scored.sort((a, b) => b.score - a.score);
  const best = scored[0];
  const second = scored[1];

  if (!best) {
    const fallbackSample = parseDelimitedSample(sampleText, ',', quote, 120);
    return {
      sample: fallbackSample,
      dialect: {
        delimiter: ',',
        delimiterConfidence: 'low',
        quote,
        escape: quote,
        hasHeader: true,
        headerConfidence: 'low',
        headerRowIndex: 0,
        leadingSkipRows: 0,
        lineEnding: fallbackSample.lineEnding,
      },
    };
  }

  let delimiterConfidence: Confidence = 'high';
  if (best.modalCols <= 1) {
    delimiterConfidence = 'low';
  } else if (second && second.score > 0 && best.score - second.score < 12) {
    delimiterConfidence = 'low';
  } else if (best.consistency < 0.85) {
    delimiterConfidence = 'medium';
  }

  const fullSample = parseDelimitedSample(sampleText, best.delim, quote, 200);
  const headerRowIndex = overrides?.headerRowIndex ?? best.header.headerRowIndex;
  const hasHeader = overrides?.hasHeader ?? best.header.hasHeader;

  return {
    sample: fullSample,
    dialect: {
      delimiter: best.delim,
      delimiterConfidence,
      quote,
      escape: quote,
      hasHeader,
      headerConfidence: overrides?.hasHeader !== undefined ? 'high' : best.header.headerConfidence,
      headerRowIndex,
      leadingSkipRows: headerRowIndex,
      lineEnding: fullSample.lineEnding,
    },
  };
}

export function estimateTotalCsvRows(totalBytes: number, sampleBytesCount: number, sampleRowCount: number): number {
  if (totalBytes <= 0 || sampleBytesCount <= 0 || sampleRowCount <= 0) return sampleRowCount;
  if (totalBytes <= sampleBytesCount) return sampleRowCount;
  return Math.round((totalBytes / sampleBytesCount) * sampleRowCount);
}
