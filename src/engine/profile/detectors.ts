// Pure helper functions for histogram binning, likely-identifier detection, and severity sorting.
// Framework-free: unit-testable without DuckDB or React.
import type { VersionColumnSchema } from '../storage/db';
import type { HistogramBin, IdentifierHint, QualityIssue, QualityIssueSeverity } from './specs';

const IDENTIFIER_NAME_PATTERN =
  /(^|_|\s)(id|code|sku|key|token|serial|ref|acct|account|cust|customer|order|txn|transaction|invoice|ticket|badge|member|uuid|guid|hash)($|_|\s)/i;

/**
 * Computes Freedman-Diaconis (with Sturges fallback) bin count bounded to [6, 16]
 * for clean SVG rendering and deterministic reproducibility.
 */
export function chooseHistogramBinCount(params: {
  readonly minNum: number;
  readonly maxNum: number;
  readonly iqr: number | null;
  readonly sampleNonNullCount: number;
}): { readonly method: 'equal_width_fd' | 'single_value' | 'none'; readonly binCount: number } {
  const { minNum, maxNum, iqr, sampleNonNullCount } = params;
  if (sampleNonNullCount <= 0 || !Number.isFinite(minNum) || !Number.isFinite(maxNum)) {
    return { method: 'none', binCount: 0 };
  }
  if (minNum === maxNum) {
    return { method: 'single_value', binCount: 1 };
  }
  const range = maxNum - minNum;
  let bins: number;
  if (iqr !== null && iqr > 0 && sampleNonNullCount >= 4) {
    const fdWidth = (2 * iqr) / Math.cbrt(sampleNonNullCount);
    bins = fdWidth > 0 ? Math.ceil(range / fdWidth) : 10;
  } else {
    bins = Math.ceil(Math.log2(sampleNonNullCount) + 1);
  }
  const clamped = Math.max(6, Math.min(16, Math.min(bins, sampleNonNullCount)));
  return { method: 'equal_width_fd', binCount: Math.max(2, clamped) };
}

export function buildHistogramBinsFromCounts(params: {
  readonly minNum: number;
  readonly maxNum: number;
  readonly binCount: number;
  readonly countsByIdx: ReadonlyMap<number, number>;
  readonly totalNonNull: number;
}): HistogramBin[] {
  const { minNum, maxNum, binCount, countsByIdx, totalNonNull } = params;
  if (binCount <= 0 || totalNonNull <= 0) return [];
  if (binCount === 1 || minNum === maxNum) {
    return [
      {
        lower: minNum,
        upper: maxNum,
        lowerInclusive: true,
        upperInclusive: true,
        count: totalNonNull,
        pct: 100,
      },
    ];
  }
  const width = (maxNum - minNum) / binCount;
  const bins: HistogramBin[] = [];
  for (let i = 0; i < binCount; i++) {
    const lower = minNum + i * width;
    const upper = i === binCount - 1 ? maxNum : minNum + (i + 1) * width;
    const count = countsByIdx.get(i) ?? 0;
    bins.push({
      lower,
      upper,
      lowerInclusive: true,
      upperInclusive: i === binCount - 1,
      count,
      pct: (count / totalNonNull) * 100,
    });
  }
  return bins;
}

/**
 * Evaluates whether a column behaves like an identifier.
 * Returns reasons transparently so users can verify why a column was hinted.
 */
export function evaluateIdentifierHint(params: {
  readonly col: VersionColumnSchema;
  readonly nonNullCount: number;
  readonly distinctCount: number;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly structuredIdMatchCount: number;
  readonly sampleNonNullCount: number;
}): IdentifierHint {
  const { col, nonNullCount, distinctCount, minLength, maxLength, structuredIdMatchCount, sampleNonNullCount } = params;

  if (col.type === 'boolean' || col.type === 'date' || col.type === 'datetime') {
    return { isLikelyIdentifier: false, reasons: [] };
  }

  const reasons: string[] = [];
  if (col.role === 'identifier') {
    reasons.push('Marked as identifier role during import.');
    return { isLikelyIdentifier: true, reasons };
  }

  if (nonNullCount < 10) {
    return { isLikelyIdentifier: false, reasons: [] };
  }

  const uniquenessRatio = distinctCount / nonNullCount;
  const nameMatches = IDENTIFIER_NAME_PATTERN.test(col.name);

  if (col.type === 'integer') {
    if (uniquenessRatio >= 0.98 && (nameMatches || nonNullCount >= 20)) {
      reasons.push(`${(uniquenessRatio * 100).toFixed(1)}% of non-null integer values are unique.`);
      if (nameMatches) reasons.push(`Column name "${col.name}" matches common identifier naming.`);
      return { isLikelyIdentifier: true, reasons };
    }
    return { isLikelyIdentifier: false, reasons: [] };
  }

  if (col.type === 'decimal') {
    // Decimal measures are rarely identifiers; never auto-hint decimal measures.
    return { isLikelyIdentifier: false, reasons: [] };
  }

  // Text column heuristics
  const structuredRatio = sampleNonNullCount > 0 ? structuredIdMatchCount / sampleNonNullCount : 0;
  const constantCompactLength =
    minLength !== null && maxLength !== null && minLength === maxLength && minLength >= 4 && maxLength <= 36;

  if (
    uniquenessRatio >= 0.95 &&
    (structuredRatio >= 0.8 || nameMatches || (constantCompactLength && nonNullCount >= 20))
  ) {
    reasons.push(
      `${(uniquenessRatio * 100).toFixed(1)}% of non-null values are distinct (${distinctCount.toLocaleString('en-US')} of ${nonNullCount.toLocaleString('en-US')}).`,
    );
    if (structuredRatio >= 0.8) {
      reasons.push(
        `${(structuredRatio * 100).toFixed(0)}% of sampled values follow a structured ID or leading-zero code pattern.`,
      );
    }
    if (constantCompactLength) {
      reasons.push(`Every non-null value has the exact same length (${minLength} characters).`);
    }
    if (nameMatches) {
      reasons.push(`Column name "${col.name}" matches common identifier naming.`);
    }
    return { isLikelyIdentifier: true, reasons };
  }

  return { isLikelyIdentifier: false, reasons: [] };
}

const SEVERITY_ORDER: Readonly<Record<QualityIssueSeverity, number>> = {
  high: 0,
  medium: 1,
  low: 2,
  info: 3,
};

export function sortQualityIssues(issues: readonly QualityIssue[]): QualityIssue[] {
  return [...issues].sort((a, b) => {
    const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sevDiff !== 0) return sevDiff;
    const rowDiff = b.affectedRowCount - a.affectedRowCount;
    if (rowDiff !== 0) return rowDiff;
    return a.id.localeCompare(b.id);
  });
}

export function visualizeWhitespace(raw: string): string {
  const leading = raw.match(/^\s+/)?.[0] ?? '';
  const trailing = raw.match(/\s+$/)?.[0] ?? '';
  const core = raw.slice(leading.length, raw.length - trailing.length);
  const dot = (s: string) => s.replace(/ /g, '·').replace(/\t/g, '\\t');
  return `${dot(leading)}${core}${dot(trailing)}`;
}

export function pctOf(part: number, whole: number): number {
  if (whole <= 0) return 0;
  return Math.min(100, Math.max(0, (part / whole) * 100));
}
