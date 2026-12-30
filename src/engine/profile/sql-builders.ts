// Pure SQL builders for DuckDB-WASM Dataset Quality Profiling (FR-DQ-001..006).
// Framework-free: every identifier and literal is escaped via sqlIdent / sqlStringLiteral.
// All wide-column queries batch into chunks of <= 25 columns to avoid DuckDB-WASM memory spikes.
import { sqlIdent, sqlStringLiteral } from '../ingest/duckdb-types';
import type { VersionColumnSchema } from '../storage/db';
import { MAX_PROFILE_BATCH_SIZE, type SamplingInfo } from './specs';

export const PROVENANCE_COLUMNS = new Set(['_dm_row_id', '_dm_src_ref']);
export const IMPLAUSIBLE_MIN_DATE = '1900-01-01';
export const MAD_CONSISTENCY = 0.6745;
export const MAD_Z_THRESHOLD = 3.5;

export function getUserColumns(schema: readonly VersionColumnSchema[]): readonly VersionColumnSchema[] {
  return schema.filter((c) => !PROVENANCE_COLUMNS.has(c.name));
}

export function chunkColumns<T>(items: readonly T[], batchSize: number): T[][] {
  const safeSize = Math.max(1, Math.min(MAX_PROFILE_BATCH_SIZE, Math.trunc(batchSize)));
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += safeSize) {
    out.push(items.slice(i, i + safeSize));
  }
  return out;
}

/** Deterministic sampling predicate over 1-based gap-free `_dm_row_id`. */
export function buildSampleWhereClause(sampling: SamplingInfo, alias = '_dm_p'): string {
  if (sampling.mode === 'exact' || sampling.stride <= 1) return 'TRUE';
  return `((${alias}._dm_row_id - 1) % ${Math.trunc(sampling.stride)}) = 0`;
}

export function isNumericType(type: string): boolean {
  return type === 'integer' || type === 'decimal' || type === 'double';
}

export function isTemporalType(type: string): boolean {
  return type === 'date' || type === 'datetime';
}

/**
 * Compiles batched exact linear base statistics for up to 25 columns over 100% of dataset rows.
 * Distinct count switches to APPROX_COUNT_DISTINCT only when `sampling.approximateDistinct === true`.
 * BIGINT/DECIMAL min/max and TIMESTAMP min/max are formatted as VARCHAR in SQL to avoid JS precision loss.
 */
export function buildBaseMetricsBatchSql(params: {
  readonly fromSql: string;
  readonly columns: readonly VersionColumnSchema[];
  readonly sampling: SamplingInfo;
  readonly asOfDate: string;
}): string {
  const exprs: string[] = ['CAST(COUNT(*) AS BIGINT) AS _total_rows'];
  const asOfLiteral = sqlStringLiteral(params.asOfDate);
  const minPlausibleLiteral = sqlStringLiteral(IMPLAUSIBLE_MIN_DATE);

  params.columns.forEach((col, i) => {
    const q = `_dm_p.${sqlIdent(col.name)}`;
    const p = `c${i}`;
    exprs.push(`CAST(COUNT(${q}) AS BIGINT) AS ${p}_nn`);
    exprs.push(`CAST(COUNT(*) - COUNT(${q}) AS BIGINT) AS ${p}_null`);
    if (params.sampling.approximateDistinct) {
      exprs.push(`CAST(APPROX_COUNT_DISTINCT(${q}) AS BIGINT) AS ${p}_dist`);
    } else {
      exprs.push(`CAST(COUNT(DISTINCT ${q}) AS BIGINT) AS ${p}_dist`);
    }

    if (col.type === 'text') {
      exprs.push(`CAST(COUNT(*) FILTER (WHERE ${q} = '') AS BIGINT) AS ${p}_empty`);
      exprs.push(`CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND length(trim(${q})) = 0) AS BIGINT) AS ${p}_wsonly`);
      exprs.push(`CAST(MIN(length(${q})) AS BIGINT) AS ${p}_minlen`);
      exprs.push(`CAST(MAX(length(${q})) AS BIGINT) AS ${p}_maxlen`);
      exprs.push(`CAST(AVG(CAST(length(${q}) AS DOUBLE)) AS DOUBLE) AS ${p}_avglen`);
    } else if (isNumericType(col.type)) {
      exprs.push(`CAST(MIN(${q}) AS VARCHAR) AS ${p}_min`);
      exprs.push(`CAST(MAX(${q}) AS VARCHAR) AS ${p}_max`);
      exprs.push(`CAST(MIN(CAST(${q} AS DOUBLE)) AS DOUBLE) AS ${p}_min_num`);
      exprs.push(`CAST(MAX(CAST(${q} AS DOUBLE)) AS DOUBLE) AS ${p}_max_num`);
      exprs.push(`CAST(AVG(CAST(${q} AS DOUBLE)) AS DOUBLE) AS ${p}_mean`);
      exprs.push(`CAST(STDDEV_SAMP(CAST(${q} AS DOUBLE)) AS DOUBLE) AS ${p}_std`);
    } else if (isTemporalType(col.type)) {
      const fmt = col.type === 'datetime' ? `'%Y-%m-%d %H:%M:%S'` : `'%Y-%m-%d'`;
      exprs.push(`strftime(MIN(${q}), ${fmt}) AS ${p}_mindate`);
      exprs.push(`strftime(MAX(${q}), ${fmt}) AS ${p}_maxdate`);
      exprs.push(`CAST(datediff('day', CAST(MIN(${q}) AS DATE), CAST(MAX(${q}) AS DATE)) AS BIGINT) AS ${p}_span`);
      exprs.push(
        `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND CAST(${q} AS DATE) > CAST(${asOfLiteral} AS DATE)) AS BIGINT) AS ${p}_future`,
      );
      exprs.push(
        `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND CAST(${q} AS DATE) < CAST(${minPlausibleLiteral} AS DATE)) AS BIGINT) AS ${p}_past`,
      );
    }
  });

  return `SELECT ${exprs.join(', ')} FROM ${params.fromSql} AS _dm_p`;
}

/** Exact empty-row count (rows where every user column is NULL, ignoring provenance columns). */
export function buildEmptyRowsSql(params: {
  readonly fromSql: string;
  readonly userColumns: readonly VersionColumnSchema[];
  readonly maxExamples: number;
}): { readonly countSql: string; readonly examplesSql: string } {
  const allNullPred = params.userColumns.map((c) => `_dm_p.${sqlIdent(c.name)} IS NULL`).join(' AND ');
  return {
    countSql: `SELECT CAST(COUNT(*) AS BIGINT) AS cnt FROM ${params.fromSql} AS _dm_p WHERE ${allNullPred}`,
    examplesSql: `
      SELECT CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id, CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref
      FROM ${params.fromSql} AS _dm_p
      WHERE ${allNullPred}
      ORDER BY _dm_p._dm_row_id ASC
      LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
    `,
  };
}

/** Batched linear quantiles (`QUANTILE_CONT`) for up to 25 numeric columns over the active sample. */
export function buildQuantilesBatchSql(params: {
  readonly fromSql: string;
  readonly columns: readonly VersionColumnSchema[];
  readonly sampling: SamplingInfo;
}): string {
  const where = buildSampleWhereClause(params.sampling);
  const exprs: string[] = ['CAST(COUNT(*) AS BIGINT) AS _sample_rows'];
  params.columns.forEach((col, i) => {
    const num = `CAST(_dm_p.${sqlIdent(col.name)} AS DOUBLE)`;
    const p = `c${i}`;
    exprs.push(`CAST(QUANTILE_CONT(${num}, 0.05) AS DOUBLE) AS ${p}_p05`);
    exprs.push(`CAST(QUANTILE_CONT(${num}, 0.25) AS DOUBLE) AS ${p}_p25`);
    exprs.push(`CAST(QUANTILE_CONT(${num}, 0.50) AS DOUBLE) AS ${p}_p50`);
    exprs.push(`CAST(QUANTILE_CONT(${num}, 0.75) AS DOUBLE) AS ${p}_p75`);
    exprs.push(`CAST(QUANTILE_CONT(${num}, 0.95) AS DOUBLE) AS ${p}_p95`);
  });
  return `SELECT ${exprs.join(', ')} FROM ${params.fromSql} AS _dm_p WHERE ${where}`;
}

export interface MadBatchItem {
  readonly name: string;
  readonly median: number;
}

/** Batched raw MAD `median(|x - median|)` using linear `QUANTILE_CONT(..., 0.50)`. */
export function buildMadBatchSql(params: {
  readonly fromSql: string;
  readonly items: readonly MadBatchItem[];
  readonly sampling: SamplingInfo;
}): string {
  const where = buildSampleWhereClause(params.sampling);
  const exprs = params.items.map((item, i) => {
    const num = `CAST(_dm_p.${sqlIdent(item.name)} AS DOUBLE)`;
    const med = Number.isFinite(item.median) ? String(item.median) : '0';
    return `CAST(QUANTILE_CONT(ABS(${num} - (${med})), 0.50) AS DOUBLE) AS c${i}_mad`;
  });
  return `SELECT ${exprs.join(', ')} FROM ${params.fromSql} AS _dm_p WHERE ${where}`;
}

export interface OutlierCountBatchItem {
  readonly name: string;
  readonly median: number;
  readonly iqrLower: number | null;
  readonly iqrUpper: number | null;
  readonly mad: number | null;
}

/** Batched IQR and robust MAD outlier candidate counts over the active sample. */
export function buildOutlierCountsBatchSql(params: {
  readonly fromSql: string;
  readonly items: readonly OutlierCountBatchItem[];
  readonly sampling: SamplingInfo;
}): string {
  const where = buildSampleWhereClause(params.sampling);
  const exprs: string[] = [];
  params.items.forEach((item, i) => {
    const q = `_dm_p.${sqlIdent(item.name)}`;
    const num = `CAST(${q} AS DOUBLE)`;
    if (item.iqrLower !== null && item.iqrUpper !== null) {
      exprs.push(
        `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND (${num} < (${item.iqrLower}) OR ${num} > (${item.iqrUpper}))) AS BIGINT) AS c${i}_iqr_cnt`,
      );
    } else {
      exprs.push(`CAST(0 AS BIGINT) AS c${i}_iqr_cnt`);
    }
    if (item.mad !== null && item.mad > 0) {
      exprs.push(
        `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND ABS(${MAD_CONSISTENCY} * (${num} - (${item.median})) / (${item.mad})) > ${MAD_Z_THRESHOLD}) AS BIGINT) AS c${i}_mad_cnt`,
      );
    } else {
      exprs.push(`CAST(0 AS BIGINT) AS c${i}_mad_cnt`);
    }
  });
  return `SELECT ${exprs.join(', ')} FROM ${params.fromSql} AS _dm_p WHERE ${where}`;
}

export function buildOutlierExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly median: number;
  readonly iqrLower: number | null;
  readonly iqrUpper: number | null;
  readonly mad: number | null;
  readonly sampling: SamplingInfo;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const num = `CAST(${q} AS DOUBLE)`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const clauses: string[] = [];
  if (params.iqrLower !== null && params.iqrUpper !== null) {
    clauses.push(`(${num} < (${params.iqrLower}) OR ${num} > (${params.iqrUpper}))`);
  }
  if (params.mad !== null && params.mad > 0) {
    clauses.push(`(ABS(${MAD_CONSISTENCY} * (${num} - (${params.median})) / (${params.mad})) > ${MAD_Z_THRESHOLD})`);
  }
  const outlierPred = clauses.length > 0 ? clauses.join(' OR ') : 'FALSE';
  const madZExpr =
    params.mad !== null && params.mad > 0
      ? `CAST(ABS(${MAD_CONSISTENCY} * (${num} - (${params.median})) / (${params.mad})) AS DOUBLE)`
      : 'CAST(NULL AS DOUBLE)';

  return `
    SELECT
      CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id,
      CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref,
      CAST(${q} AS VARCHAR) AS raw_val,
      ${num} AS num_val,
      ${madZExpr} AS mad_z
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL AND (${outlierPred})
    ORDER BY ABS(${num} - (${params.median})) DESC, _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}

/** Fixed-width histogram binning SQL over the active sample. */
export function buildHistogramSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly minNum: number;
  readonly maxNum: number;
  readonly binCount: number;
  readonly sampling: SamplingInfo;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const num = `CAST(${q} AS DOUBLE)`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const width = (params.maxNum - params.minNum) / params.binCount;
  const maxBinIdx = params.binCount - 1;
  return `
    SELECT
      CAST(LEAST(${maxBinIdx}, GREATEST(0, CAST(FLOOR((${num} - (${params.minNum})) / (${width})) AS BIGINT))) AS BIGINT) AS bin_idx,
      CAST(COUNT(*) AS BIGINT) AS cnt
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL
    GROUP BY bin_idx
    ORDER BY bin_idx ASC
  `;
}

/** Batched text whitespace and numeric/date pattern counts over the active sample. */
export function buildTextPatternsBatchSql(params: {
  readonly fromSql: string;
  readonly columns: readonly VersionColumnSchema[];
  readonly sampling: SamplingInfo;
}): string {
  const where = buildSampleWhereClause(params.sampling);
  const numRegex = sqlStringLiteral(
    '^\\s*(\\(?[€$£¥]?\\s*[+-]?(\\d{1,3}(,\\d{3})+(\\.\\d+)?|\\d+(\\.\\d+)?([eE][+-]?\\d+)?)[€$£¥]?\\s*%?\\)?)\\s*$',
  );
  const isoDateRegex = sqlStringLiteral('^\\s*\\d{4}-\\d{2}-\\d{2}\\s*$');
  const slashDateRegex = sqlStringLiteral('^\\s*\\d{1,2}/\\d{1,2}/\\d{2,4}\\s*$');
  const dashDmyRegex = sqlStringLiteral('^\\s*\\d{1,2}-\\d{1,2}-\\d{4}\\s*$');
  const structuredIdRegex = sqlStringLiteral(
    '^([A-Za-z]{1,6}[-_]\\d{3,}|0\\d{3,}|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})$',
  );

  const exprs: string[] = [];
  params.columns.forEach((col, i) => {
    const q = `_dm_p.${sqlIdent(col.name)}`;
    const t = `trim(${q})`;
    const p = `c${i}`;
    exprs.push(`CAST(COUNT(${q}) AS BIGINT) AS ${p}_snn`);
    exprs.push(`CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND ${q} != ${t}) AS BIGINT) AS ${p}_ws`);
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND length(${t}) > 0 AND regexp_matches(${q}, ${numRegex})) AS BIGINT) AS ${p}_numlike`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${isoDateRegex})) AS BIGINT) AS ${p}_iso_shape`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${isoDateRegex}) AND try_strptime(${t}, '%Y-%m-%d') IS NULL) AS BIGINT) AS ${p}_iso_invalid`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${slashDateRegex})) AS BIGINT) AS ${p}_slash_shape`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${slashDateRegex}) AND try_strptime(${t}, '%m/%d/%Y') IS NULL AND try_strptime(${t}, '%d/%m/%Y') IS NULL AND try_strptime(${t}, '%m/%d/%y') IS NULL AND try_strptime(${t}, '%d/%m/%y') IS NULL) AS BIGINT) AS ${p}_slash_invalid`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${dashDmyRegex})) AS BIGINT) AS ${p}_dashdmy_shape`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${q}, ${dashDmyRegex}) AND try_strptime(${t}, '%d-%m-%Y') IS NULL AND try_strptime(${t}, '%m-%d-%Y') IS NULL) AS BIGINT) AS ${p}_dashdmy_invalid`,
    );
    exprs.push(
      `CAST(COUNT(*) FILTER (WHERE ${q} IS NOT NULL AND regexp_matches(${t}, ${structuredIdRegex})) AS BIGINT) AS ${p}_idpat`,
    );
  });

  return `SELECT ${exprs.join(', ')} FROM ${params.fromSql} AS _dm_p WHERE ${where}`;
}

export function buildWhitespaceExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly sampling: SamplingInfo;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const whereSample = buildSampleWhereClause(params.sampling);
  return `
    SELECT CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id, CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref, ${q} AS val
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL AND ${q} != trim(${q})
    ORDER BY _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}

export function buildNonNumericTextExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly sampling: SamplingInfo;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const numRegex = sqlStringLiteral(
    '^\\s*(\\(?[€$£¥]?\\s*[+-]?(\\d{1,3}(,\\d{3})+(\\.\\d+)?|\\d+(\\.\\d+)?([eE][+-]?\\d+)?)[€$£¥]?\\s*%?\\)?)\\s*$',
  );
  return `
    SELECT CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id, CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref, ${q} AS val
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL AND length(trim(${q})) > 0 AND NOT regexp_matches(${q}, ${numRegex})
    ORDER BY _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}

export function buildMixedOrInvalidDateExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly sampling: SamplingInfo;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const t = `trim(${q})`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const isoDateRegex = sqlStringLiteral('^\\s*\\d{4}-\\d{2}-\\d{2}\\s*$');
  const slashDateRegex = sqlStringLiteral('^\\s*\\d{1,2}/\\d{1,2}/\\d{2,4}\\s*$');
  const dashDmyRegex = sqlStringLiteral('^\\s*\\d{1,2}-\\d{1,2}-\\d{4}\\s*$');
  return `
    SELECT
      CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id,
      CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref,
      ${q} AS val,
      CASE
        WHEN regexp_matches(${q}, ${isoDateRegex}) AND try_strptime(${t}, '%Y-%m-%d') IS NULL THEN 'invalid_iso_date'
        WHEN regexp_matches(${q}, ${slashDateRegex}) AND try_strptime(${t}, '%m/%d/%Y') IS NULL AND try_strptime(${t}, '%d/%m/%Y') IS NULL AND try_strptime(${t}, '%m/%d/%y') IS NULL AND try_strptime(${t}, '%d/%m/%y') IS NULL THEN 'invalid_slash_date'
        WHEN regexp_matches(${q}, ${dashDmyRegex}) AND try_strptime(${t}, '%d-%m-%Y') IS NULL AND try_strptime(${t}, '%m-%d-%Y') IS NULL THEN 'invalid_dash_date'
        WHEN regexp_matches(${q}, ${isoDateRegex}) THEN 'iso_format'
        WHEN regexp_matches(${q}, ${slashDateRegex}) THEN 'slash_format'
        WHEN regexp_matches(${q}, ${dashDmyRegex}) THEN 'dash_dmy_format'
        ELSE 'unparseable_text'
      END AS date_kind
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL AND length(${t}) > 0
    ORDER BY
      CASE
        WHEN (regexp_matches(${q}, ${isoDateRegex}) AND try_strptime(${t}, '%Y-%m-%d') IS NULL)
          OR (regexp_matches(${q}, ${slashDateRegex}) AND try_strptime(${t}, '%m/%d/%Y') IS NULL AND try_strptime(${t}, '%d/%m/%Y') IS NULL AND try_strptime(${t}, '%m/%d/%y') IS NULL AND try_strptime(${t}, '%d/%m/%y') IS NULL)
          OR (regexp_matches(${q}, ${dashDmyRegex}) AND try_strptime(${t}, '%d-%m-%Y') IS NULL AND try_strptime(${t}, '%m-%d-%Y') IS NULL)
        THEN 0
        WHEN NOT regexp_matches(${q}, ${isoDateRegex}) AND NOT regexp_matches(${q}, ${slashDateRegex}) AND NOT regexp_matches(${q}, ${dashDmyRegex}) THEN 1
        ELSE 2
      END ASC,
      _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}

export function buildTemporalAnomalyExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly colType: 'date' | 'datetime';
  readonly asOfDate: string;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const fmt = params.colType === 'datetime' ? `'%Y-%m-%d %H:%M:%S'` : `'%Y-%m-%d'`;
  const asOfLiteral = sqlStringLiteral(params.asOfDate);
  const minPlausibleLiteral = sqlStringLiteral(IMPLAUSIBLE_MIN_DATE);
  return `
    SELECT
      CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id,
      CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref,
      strftime(${q}, ${fmt}) AS val,
      CASE
        WHEN CAST(${q} AS DATE) > CAST(${asOfLiteral} AS DATE) THEN 'future'
        ELSE 'implausible_past'
      END AS anomaly_kind
    FROM ${params.fromSql} AS _dm_p
    WHERE ${q} IS NOT NULL
      AND (CAST(${q} AS DATE) > CAST(${asOfLiteral} AS DATE) OR CAST(${q} AS DATE) < CAST(${minPlausibleLiteral} AS DATE))
    ORDER BY _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}

/** Case and whitespace category variants on low/medium-cardinality text columns. */
export function buildCategoryVariantsSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly sampling: SamplingInfo;
  readonly maxGroups: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const whereSample = buildSampleWhereClause(params.sampling);
  return `
    WITH raw_counts AS (
      SELECT
        ${q} AS raw_val,
        lower(trim(${q})) AS norm_val,
        CAST(COUNT(*) AS BIGINT) AS cnt,
        CAST(MIN(_dm_p._dm_row_id) AS BIGINT) AS first_row_id,
        arg_min(_dm_p._dm_src_ref, _dm_p._dm_row_id) AS first_src_ref
      FROM ${params.fromSql} AS _dm_p
      WHERE (${whereSample}) AND ${q} IS NOT NULL AND length(trim(${q})) > 0
      GROUP BY ${q}, lower(trim(${q}))
    ),
    variant_keys AS (
      SELECT norm_val, CAST(SUM(cnt) AS BIGINT) AS total_cnt
      FROM raw_counts
      GROUP BY norm_val
      HAVING COUNT(*) > 1
      ORDER BY total_cnt DESC, norm_val ASC
      LIMIT ${Math.max(1, Math.trunc(params.maxGroups))}
    )
    SELECT
      r.norm_val,
      r.raw_val,
      r.cnt,
      r.first_row_id,
      r.first_src_ref
    FROM raw_counts AS r
    INNER JOIN variant_keys AS k USING (norm_val)
    ORDER BY k.total_cnt DESC, r.norm_val ASC, r.cnt DESC, r.raw_val ASC
  `;
}

/**
 * Fuzzy near-duplicate category suggestions using DuckDB's built-in
 * `jaro_winkler_similarity` and `damerau_levenshtein` (FR-DQ-006).
 * Excludes code-like tokens (e.g. SKU-101 vs SKU-102) to limit false positives.
 */
export function buildFuzzyCategorySuggestionsSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly sampling: SamplingInfo;
  readonly maxPairs: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const codePattern = sqlStringLiteral('^[a-z]{1,5}[-_]?\\d+$');
  return `
    WITH cats AS (
      SELECT
        lower(trim(${q})) AS norm_val,
        arg_min(trim(${q}), _dm_p._dm_row_id) AS display_val,
        CAST(COUNT(*) AS BIGINT) AS cnt,
        CAST(MIN(_dm_p._dm_row_id) AS BIGINT) AS first_row_id,
        arg_min(_dm_p._dm_src_ref, _dm_p._dm_row_id) AS first_src_ref
      FROM ${params.fromSql} AS _dm_p
      WHERE (${whereSample}) AND ${q} IS NOT NULL AND length(trim(${q})) >= 3
      GROUP BY lower(trim(${q}))
      ORDER BY cnt DESC, norm_val ASC
      LIMIT 100
    ),
    filtered AS (
      SELECT * FROM cats
      WHERE NOT regexp_matches(norm_val, ${codePattern})
    )
    SELECT
      a.display_val AS val_a,
      b.display_val AS val_b,
      a.cnt AS cnt_a,
      b.cnt AS cnt_b,
      a.first_row_id AS row_a,
      a.first_src_ref AS ref_a,
      b.first_row_id AS row_b,
      b.first_src_ref AS ref_b,
      CAST(jaro_winkler_similarity(a.norm_val, b.norm_val) AS DOUBLE) AS jw_sim,
      CAST(damerau_levenshtein(a.norm_val, b.norm_val) AS BIGINT) AS dl_dist
    FROM filtered AS a
    INNER JOIN filtered AS b
      ON a.norm_val < b.norm_val
    WHERE
      (jaro_winkler_similarity(a.norm_val, b.norm_val) >= 0.88 AND damerau_levenshtein(a.norm_val, b.norm_val) <= 2)
      OR (length(a.norm_val) >= 4 AND length(b.norm_val) >= 4 AND damerau_levenshtein(a.norm_val, b.norm_val) = 1)
    ORDER BY dl_dist ASC, jw_sim DESC, (a.cnt + b.cnt) DESC
    LIMIT ${Math.max(1, Math.trunc(params.maxPairs))}
  `;
}

/** Top N non-null value frequencies over the active sample, formatted as VARCHAR in SQL. */
export function buildTopValuesSql(params: {
  readonly fromSql: string;
  readonly col: VersionColumnSchema;
  readonly sampling: SamplingInfo;
  readonly limit: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.col.name)}`;
  const whereSample = buildSampleWhereClause(params.sampling);
  const valExpr =
    params.col.type === 'datetime'
      ? `strftime(${q}, '%Y-%m-%d %H:%M:%S')`
      : params.col.type === 'date'
        ? `strftime(${q}, '%Y-%m-%d')`
        : `CAST(${q} AS VARCHAR)`;
  return `
    SELECT
      ${valExpr} AS val,
      CAST(COUNT(*) AS BIGINT) AS cnt
    FROM ${params.fromSql} AS _dm_p
    WHERE (${whereSample}) AND ${q} IS NOT NULL
    GROUP BY ${valExpr}
    ORDER BY cnt DESC, val ASC
    LIMIT ${Math.max(1, Math.trunc(params.limit))}
  `;
}

/**
 * Collision-safe two-phase exact duplicate detection across a set of columns (approved Decision E):
 * 1. Hash prefilter groups rows by 64-bit hash to discard provably unique rows early.
 * 2. Full-column equality verification groups ONLY colliding hash buckets by the actual column values.
 * Hash collisions are NEVER treated as proof of equality.
 *
 * `hashExprOverride` is an optional test-only hook allowing unit/engine tests to inject a forced
 * constant hash (e.g. `42`) to verify collision safety end-to-end.
 */
export function buildCollisionSafeDuplicatesSql(params: {
  readonly fromSql: string;
  readonly keyColumns: readonly string[];
  readonly ignoreAllNullKeys: boolean;
  readonly maxExampleGroups: number;
  readonly hashExprOverride?: string;
}): { readonly summarySql: string; readonly examplesSql: string } {
  const colsList = params.keyColumns.map((c) => `_dm_p.${sqlIdent(c)}`).join(', ');
  const bareColsList = params.keyColumns.map((c) => sqlIdent(c)).join(', ');
  const hashExpr = params.hashExprOverride ?? `hash(${colsList})`;
  const nonNullFilter = params.ignoreAllNullKeys
    ? `WHERE ${params.keyColumns.map((c) => `_dm_p.${sqlIdent(c)} IS NOT NULL`).join(' OR ')}`
    : '';
  const displayKeyExpr =
    params.keyColumns.length === 1
      ? `COALESCE(CAST(${sqlIdent(params.keyColumns[0] ?? '')} AS VARCHAR), 'NULL')`
      : `concat_ws(' | ', ${params.keyColumns
          .slice(0, 4)
          .map((c) => `COALESCE(CAST(${sqlIdent(c)} AS VARCHAR), 'NULL')`)
          .join(', ')})`;

  const cte = `
    WITH hashed AS (
      SELECT
        _dm_p._dm_row_id,
        _dm_p._dm_src_ref,
        ${hashExpr} AS _dm_row_hash,
        ${colsList}
      FROM ${params.fromSql} AS _dm_p
      ${nonNullFilter}
    ),
    candidate_hashes AS (
      SELECT _dm_row_hash
      FROM hashed
      GROUP BY _dm_row_hash
      HAVING COUNT(*) > 1
    ),
    verified_groups AS (
      SELECT
        ${bareColsList},
        CAST(COUNT(*) AS BIGINT) AS dup_cnt,
        CAST(MIN(_dm_row_id) AS BIGINT) AS first_row_id,
        arg_min(_dm_src_ref, _dm_row_id) AS first_src_ref,
        CAST(MAX(_dm_row_id) AS BIGINT) AS last_row_id,
        arg_max(_dm_src_ref, _dm_row_id) AS last_src_ref
      FROM hashed
      INNER JOIN candidate_hashes USING (_dm_row_hash)
      GROUP BY ${bareColsList}
      HAVING COUNT(*) > 1
    )
  `;

  const summarySql = `
    ${cte}
    SELECT
      CAST(COUNT(*) AS BIGINT) AS group_cnt,
      CAST(COALESCE(SUM(dup_cnt), 0) AS BIGINT) AS involved_rows,
      CAST(COALESCE(SUM(dup_cnt - 1), 0) AS BIGINT) AS extra_rows
    FROM verified_groups
  `;

  const examplesSql = `
    ${cte}
    SELECT
      ${displayKeyExpr} AS key_preview,
      dup_cnt,
      first_row_id,
      first_src_ref,
      last_row_id,
      last_src_ref
    FROM verified_groups
    ORDER BY dup_cnt DESC, first_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExampleGroups))}
  `;

  return { summarySql, examplesSql };
}

/** Sample null-row examples for a column with missing values. */
export function buildNullExamplesSql(params: {
  readonly fromSql: string;
  readonly columnName: string;
  readonly maxExamples: number;
}): string {
  const q = `_dm_p.${sqlIdent(params.columnName)}`;
  return `
    SELECT CAST(_dm_p._dm_row_id AS BIGINT) AS _dm_row_id, CAST(_dm_p._dm_src_ref AS VARCHAR) AS _dm_src_ref
    FROM ${params.fromSql} AS _dm_p
    WHERE ${q} IS NULL
    ORDER BY _dm_p._dm_row_id ASC
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
}
