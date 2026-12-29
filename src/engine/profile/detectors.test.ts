import { describe, expect, it } from 'vitest';
import type { VersionColumnSchema } from '../storage/db';
import {
  buildHistogramBinsFromCounts,
  chooseHistogramBinCount,
  evaluateIdentifierHint,
  pctOf,
  sortQualityIssues,
  visualizeWhitespace,
} from './detectors';
import type { QualityIssue } from './specs';
import { buildCollisionSafeDuplicatesSql, buildSampleWhereClause, chunkColumns } from './sql-builders';

describe('Profiling detectors and SQL builder utilities', () => {
  it('chunks wide column lists into batches of at most 25 columns', () => {
    const cols = Array.from({ length: 63 }, (_, i) => `col_${i}`);
    const batches = chunkColumns(cols, 25);
    expect(batches.map((b) => b.length)).toEqual([25, 25, 13]);
    // Respects MAX_PROFILE_BATCH_SIZE cap even if caller passes a higher number
    const capped = chunkColumns(cols, 100);
    expect(capped.every((b) => b.length <= 25)).toBe(true);
  });

  it('builds deterministic _dm_row_id modulo stride clauses when sampled', () => {
    expect(
      buildSampleWhereClause({
        mode: 'exact',
        datasetRows: 100,
        sampleSize: 100,
        samplingFraction: 1,
        strategy: 'full_scan',
        stride: 1,
        exactLinearMetrics: true,
        approximateDistinct: false,
        description: 'exact',
      }),
    ).toBe('TRUE');

    expect(
      buildSampleWhereClause({
        mode: 'sampled',
        datasetRows: 5_000_000,
        sampleSize: 100_000,
        samplingFraction: 0.02,
        strategy: 'deterministic_rowid_stride',
        stride: 50,
        exactLinearMetrics: true,
        approximateDistinct: true,
        description: 'sampled',
      }),
    ).toBe('((_dm_p._dm_row_id - 1) % 50) = 0');
  });

  it('compiles collision-safe two-phase duplicate SQL with hash prefilter and full-column GROUP BY', () => {
    const { summarySql, examplesSql } = buildCollisionSafeDuplicatesSql({
      fromSql: "read_parquet('opfs://test.parquet')",
      keyColumns: ['col"a', 'col_b'],
      ignoreAllNullKeys: false,
      maxExampleGroups: 5,
    });
    expect(summarySql).toContain('candidate_hashes');
    expect(summarySql).toContain('INNER JOIN candidate_hashes USING (_dm_row_hash)');
    expect(summarySql).toContain('GROUP BY "col""a", "col_b"');
    expect(examplesSql).toContain('LIMIT 5');
  });

  it('computes bounded Freedman-Diaconis histogram bins cleanly', () => {
    const single = chooseHistogramBinCount({ minNum: 5, maxNum: 5, iqr: 0, sampleNonNullCount: 20 });
    expect(single).toEqual({ method: 'single_value', binCount: 1 });

    const multi = chooseHistogramBinCount({ minNum: 0, maxNum: 100, iqr: 20, sampleNonNullCount: 1000 });
    expect(multi.method).toBe('equal_width_fd');
    expect(multi.binCount).toBeGreaterThanOrEqual(6);
    expect(multi.binCount).toBeLessThanOrEqual(16);

    const bins = buildHistogramBinsFromCounts({
      minNum: 0,
      maxNum: 10,
      binCount: 2,
      countsByIdx: new Map([
        [0, 3],
        [1, 7],
      ]),
      totalNonNull: 10,
    });
    expect(bins).toHaveLength(2);
    expect(bins[0]?.pct).toBe(30);
    expect(bins[1]?.upperInclusive).toBe(true);
    expect(bins[1]?.pct).toBe(70);
  });

  it('evaluates likely identifier hints without falsely hinting decimal measures or low-cardinality text', () => {
    const textCol: VersionColumnSchema = {
      name: 'tracking_token',
      originalHeader: 'tracking_token',
      type: 'text',
      role: 'text',
      defaultAggregation: 'none',
    };
    const hinted = evaluateIdentifierHint({
      col: textCol,
      nonNullCount: 25,
      distinctCount: 24,
      minLength: 7,
      maxLength: 7,
      structuredIdMatchCount: 25,
      sampleNonNullCount: 25,
    });
    expect(hinted.isLikelyIdentifier).toBe(true);
    expect(hinted.reasons.length).toBeGreaterThanOrEqual(2);

    const decimalCol: VersionColumnSchema = {
      name: 'revenue',
      originalHeader: 'revenue',
      type: 'decimal',
      role: 'measure.additive',
      defaultAggregation: 'sum',
    };
    expect(
      evaluateIdentifierHint({
        col: decimalCol,
        nonNullCount: 100,
        distinctCount: 100,
        minLength: null,
        maxLength: null,
        structuredIdMatchCount: 0,
        sampleNonNullCount: 0,
      }).isLikelyIdentifier,
    ).toBe(false);
  });

  it('visualizes leading and trailing spaces and sorts issues deterministically by severity then affected rows', () => {
    expect(visualizeWhitespace('  North \t')).toBe('··North·\\t');
    expect(pctOf(1, 4)).toBe(25);
    expect(pctOf(0, 0)).toBe(0);

    const makeIssue = (id: string, severity: QualityIssue['severity'], rows: number): QualityIssue => ({
      id,
      kind: 'missing_values',
      category: 'completeness',
      classification: 'quality_issue',
      severity,
      title: id,
      description: 'desc',
      caveat: 'caveat',
      columns: [],
      affectedRowCount: rows,
      affectedRowPct: 10,
      affectedColumnCount: 1,
      isApproximate: false,
      evaluationScope: 'full_dataset',
      sampleSize: 100,
      method: { name: 'm', params: {} },
      examples: [],
    });

    const sorted = sortQualityIssues([
      makeIssue('a', 'low', 50),
      makeIssue('b', 'high', 2),
      makeIssue('c', 'medium', 10),
      makeIssue('d', 'high', 10),
    ]);
    expect(sorted.map((s) => s.id)).toEqual(['d', 'b', 'c', 'a']);
  });
});
