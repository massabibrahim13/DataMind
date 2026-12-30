// Read-only Dataset Quality Profiling engine over DuckDB-WASM (FR-DQ-001..006).
// Framework-free: no React or DOM imports. Never mutates source files or dataset versions.
import { type EvidenceRecord, migrateEvidenceRecord } from '../evidence/schema';
import {
  type DuckDbArrowTable,
  type IngestDuckDb,
  type IngestDuckDbConnection,
  runWithDuckDbLock,
  sqlStringLiteral,
} from '../ingest/duckdb-types';
import { type ColumnType, ColumnTypeSchema, type SemanticRole, SemanticRoleSchema } from '../ingest/specs';
import { saveCompletedProfileReport } from '../storage/commit';
import {
  type AuditRecord,
  type DataMindDB,
  type DatasetRecord,
  DEFAULT_PROJECT_ID,
  type SourceRecord,
  type VersionColumnSchema,
  type VersionRecord,
} from '../storage/db';
import { toDuckDbOpfsUri, versionParquetSegments, versionSidecarSegments } from '../storage/opfs';
import {
  buildHistogramBinsFromCounts,
  chooseHistogramBinCount,
  evaluateIdentifierHint,
  pctOf,
  sortQualityIssues,
  visualizeWhitespace,
} from './detectors';
import {
  type ColumnProfile,
  formatLocalIsoDate,
  type IssueExample,
  type KeyCheckResult,
  migrateProfileReport,
  type NumericProfile,
  type ProfileConfig,
  ProfileConfigSchema,
  type ProfileReport,
  type QualityIssue,
  resolveSamplingPlan,
  type SamplingInfo,
  type TemporalProfile,
  type TextProfile,
  type TopValueEntry,
} from './specs';
import {
  buildBaseMetricsBatchSql,
  buildCategoryVariantsSql,
  buildCollisionSafeDuplicatesSql,
  buildEmptyRowsSql,
  buildFuzzyCategorySuggestionsSql,
  buildHistogramSql,
  buildMadBatchSql,
  buildMixedOrInvalidDateExamplesSql,
  buildNonNumericTextExamplesSql,
  buildNullExamplesSql,
  buildOutlierCountsBatchSql,
  buildOutlierExamplesSql,
  buildQuantilesBatchSql,
  buildTemporalAnomalyExamplesSql,
  buildTextPatternsBatchSql,
  buildTopValuesSql,
  buildWhitespaceExamplesSql,
  chunkColumns,
  getUserColumns,
  IMPLAUSIBLE_MIN_DATE,
  isNumericType,
  isTemporalType,
  MAD_CONSISTENCY,
  MAD_Z_THRESHOLD,
} from './sql-builders';

export const PROFILER_METHOD_VERSION = '1.0.0';

export class ProfileCancelledError extends Error {
  constructor(message = 'Quality profiling was cancelled before completion.') {
    super(message);
    this.name = 'ProfileCancelledError';
  }
}

export type ProfileStage =
  | 'initializing'
  | 'base_metrics'
  | 'numeric_distributions'
  | 'text_patterns'
  | 'duplicates_and_keys'
  | 'assembling_report';

export interface ProfileProgressEvent {
  readonly stage: ProfileStage;
  readonly label: string;
  readonly percent: number;
}

export interface ProfileEngineTarget {
  readonly db: IngestDuckDb;
  readonly conn: IngestDuckDbConnection;
  readonly duckdbVersion: string;
}

export interface ProfileTableParams {
  readonly engine: ProfileEngineTarget;
  readonly fromSql: string;
  readonly sidecarFromSql?: string;
  readonly datasetId: string;
  readonly datasetName: string;
  readonly version: VersionRecord;
  readonly source?: SourceRecord | null;
  readonly config?: Partial<ProfileConfig>;
  readonly appVersion?: string;
  readonly reportId?: string;
  readonly evidenceId?: string;
  readonly now?: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: ProfileProgressEvent) => void;
  /** Test-only hook to inject a colliding hash expression for exact duplicate verification tests. */
  readonly duplicateHashExprOverride?: string;
}

export interface ProfileExecutionResult {
  readonly report: ProfileReport;
  readonly evidence: EvidenceRecord;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new ProfileCancelledError();
  }
}

function toInt(val: unknown, fallback = 0): number {
  if (val === null || val === undefined) return fallback;
  if (typeof val === 'bigint') return Number(val);
  if (typeof val === 'number') return Number.isFinite(val) ? Math.trunc(val) : fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toNullableNum(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  const n = typeof val === 'bigint' ? Number(val) : Number(val);
  return Number.isFinite(n) ? n : null;
}

function toNullableStr(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  return String(val);
}

function firstRow(table: DuckDbArrowTable): Record<string, unknown> {
  const arr = table.toArray();
  return arr[0] ? arr[0].toJSON() : {};
}

function isMemoryGuardError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /out of memory|memory limit|failed to allocate|cannot allocate/i.test(msg);
}

function coerceColumnType(raw: string): ColumnType {
  const parsed = ColumnTypeSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'text';
}

function coerceSemanticRole(raw: string): SemanticRole {
  const parsed = SemanticRoleSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'text';
}

interface RawBaseColStats {
  readonly col: VersionColumnSchema;
  readonly nonNullCount: number;
  readonly nullCount: number;
  readonly distinctCount: number;
  readonly emptyStringCount: number | null;
  readonly whitespaceOnlyCount: number | null;
  readonly minLength: number | null;
  readonly maxLength: number | null;
  readonly avgLength: number | null;
  readonly minStr: string | null;
  readonly maxStr: string | null;
  readonly minNum: number | null;
  readonly maxNum: number | null;
  readonly mean: number | null;
  readonly stdDev: number | null;
  readonly minDate: string | null;
  readonly maxDate: string | null;
  readonly spanDays: number | null;
  readonly futureDateCount: number;
  readonly implausiblePastDateCount: number;
}

interface RawTextPatternStats {
  readonly sampleNonNull: number;
  readonly leadingTrailingWhitespaceCount: number;
  readonly numericLikeCount: number;
  readonly isoShapeCount: number;
  readonly isoInvalidCount: number;
  readonly slashShapeCount: number;
  readonly slashInvalidCount: number;
  readonly dashDmyShapeCount: number;
  readonly dashDmyInvalidCount: number;
  readonly structuredIdMatchCount: number;
}

function makeId(prefix: string): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replaceAll('-', '').slice(0, 16)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
  return `${prefix}_${rand}`;
}

async function querySidecarExamplesByColumn(params: {
  readonly conn: IngestDuckDbConnection;
  readonly sidecarFromSql: string;
  readonly columnName: string;
  readonly maxExamples: number;
}): Promise<IssueExample[]> {
  const sql = `
    SELECT
      CAST(_dm_sc._dm_row_id AS BIGINT) AS _dm_row_id,
      CAST(_dm_sc._dm_src_ref AS VARCHAR) AS _dm_src_ref,
      CAST(_dm_sc.raw_value AS VARCHAR) AS raw_value,
      CAST(_dm_sc.failure_reason AS VARCHAR) AS failure_reason
    FROM ${params.sidecarFromSql} AS _dm_sc
    WHERE _dm_sc.column_name = ${sqlStringLiteral(params.columnName)}
    ORDER BY _dm_sc._dm_row_id ASC NULLS LAST
    LIMIT ${Math.max(1, Math.trunc(params.maxExamples))}
  `;
  const table = await params.conn.query(sql);
  return table.toArray().map((row) => {
    const r = row.toJSON();
    return {
      rowId: r._dm_row_id === null || r._dm_row_id === undefined ? null : toInt(r._dm_row_id),
      srcRef: toNullableStr(r._dm_src_ref),
      value: toNullableStr(r.raw_value),
      detail: `Import parse failure: ${String(r.failure_reason ?? 'could not cast value')}`,
    };
  });
}

/**
 * Executes a complete read-only Dataset Quality Profile against a DuckDB relation (`fromSql`),
 * returning both the Zod-validated `ProfileReport` and its companion `EvidenceRecord`.
 */
export async function profileRelation(params: ProfileTableParams): Promise<ProfileExecutionResult> {
  const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const { engine, fromSql, version, signal, onProgress } = params;
  throwIfAborted(signal);

  const config = ProfileConfigSchema.parse({
    asOfDate: params.config?.asOfDate ?? formatLocalIsoDate(),
    ...params.config,
  });

  const userCols = getUserColumns(version.schema);
  const sampling: SamplingInfo = resolveSamplingPlan({
    datasetRows: version.rowCount,
    mode: config.mode,
    sampleTargetRows: config.sampleTargetRows,
  });

  const emitProgress = (stage: ProfileStage, label: string, percent: number) => {
    onProgress?.({ stage, label, percent: Math.max(0, Math.min(100, Math.round(percent))) });
  };

  emitProgress('initializing', 'Preparing dataset quality profile...', 5);

  const conn = engine.conn;
  const diagnosticWarnings: string[] = [];
  const issues: QualityIssue[] = [];
  const keyCheckResults: KeyCheckResult[] = [];

  // Stage 1: Exact linear base metrics across all columns in batches of <= 25 columns.
  const baseBatches = chunkColumns(userCols, config.batchSize);
  const baseByCol = new Map<string, RawBaseColStats>();
  let totalRows = version.rowCount;

  emitProgress('base_metrics', 'Computing column completeness and basic statistics...', 15);
  for (let bIdx = 0; bIdx < baseBatches.length; bIdx++) {
    throwIfAborted(signal);
    const batch = baseBatches[bIdx] ?? [];
    if (batch.length === 0) continue;
    const sql = buildBaseMetricsBatchSql({
      fromSql,
      columns: batch,
      sampling,
      asOfDate: config.asOfDate,
    });
    const row = firstRow(await conn.query(sql));
    totalRows = toInt(row._total_rows, version.rowCount);

    batch.forEach((col, i) => {
      const p = `c${i}`;
      const nonNullCount = toInt(row[`${p}_nn`]);
      const nullCount = toInt(row[`${p}_null`]);
      const rawDistinct = toInt(row[`${p}_dist`]);
      const distinctCount = sampling.approximateDistinct ? Math.min(rawDistinct, nonNullCount) : rawDistinct;
      baseByCol.set(col.name, {
        col,
        nonNullCount,
        nullCount,
        distinctCount,
        emptyStringCount: col.type === 'text' ? toInt(row[`${p}_empty`]) : null,
        whitespaceOnlyCount: col.type === 'text' ? toInt(row[`${p}_wsonly`]) : null,
        minLength: col.type === 'text' ? (nonNullCount > 0 ? toInt(row[`${p}_minlen`]) : null) : null,
        maxLength: col.type === 'text' ? (nonNullCount > 0 ? toInt(row[`${p}_maxlen`]) : null) : null,
        avgLength: col.type === 'text' ? toNullableNum(row[`${p}_avglen`]) : null,
        minStr: isNumericType(col.type) ? toNullableStr(row[`${p}_min`]) : null,
        maxStr: isNumericType(col.type) ? toNullableStr(row[`${p}_max`]) : null,
        minNum: isNumericType(col.type) ? toNullableNum(row[`${p}_min_num`]) : null,
        maxNum: isNumericType(col.type) ? toNullableNum(row[`${p}_max_num`]) : null,
        mean: isNumericType(col.type) ? toNullableNum(row[`${p}_mean`]) : null,
        stdDev: isNumericType(col.type) && nonNullCount >= 2 ? toNullableNum(row[`${p}_std`]) : null,
        minDate: isTemporalType(col.type) ? toNullableStr(row[`${p}_mindate`]) : null,
        maxDate: isTemporalType(col.type) ? toNullableStr(row[`${p}_maxdate`]) : null,
        spanDays: isTemporalType(col.type) && nonNullCount > 0 ? toInt(row[`${p}_span`]) : null,
        futureDateCount: isTemporalType(col.type) ? toInt(row[`${p}_future`]) : 0,
        implausiblePastDateCount: isTemporalType(col.type) ? toInt(row[`${p}_past`]) : 0,
      });
    });
    emitProgress(
      'base_metrics',
      `Computed base statistics (${bIdx + 1}/${baseBatches.length} batches)...`,
      15 + ((bIdx + 1) / Math.max(1, baseBatches.length)) * 18,
    );
  }

  // Empty rows check (exact across full dataset)
  let emptyRowCount = 0;
  if (userCols.length > 0 && totalRows > 0) {
    throwIfAborted(signal);
    const emptySql = buildEmptyRowsSql({ fromSql, userColumns: userCols, maxExamples: config.maxExamplesPerIssue });
    const cntRow = firstRow(await conn.query(emptySql.countSql));
    emptyRowCount = toInt(cntRow.cnt);
    if (emptyRowCount > 0) {
      const exTable = await conn.query(emptySql.examplesSql);
      const examples: IssueExample[] = exTable.toArray().map((r) => {
        const j = r.toJSON();
        return {
          rowId: toInt(j._dm_row_id),
          srcRef: toNullableStr(j._dm_src_ref),
          value: null,
          detail: 'All user columns in this row are null.',
        };
      });
      issues.push({
        id: 'iss_empty_rows',
        kind: 'empty_rows',
        category: 'completeness',
        classification: 'quality_issue',
        severity: emptyRowCount / totalRows >= 0.05 ? 'medium' : 'low',
        title: `Empty rows (${emptyRowCount.toLocaleString('en-US')})`,
        description: `${emptyRowCount.toLocaleString('en-US')} row${emptyRowCount === 1 ? '' : 's'} (${pctOf(emptyRowCount, totalRows).toFixed(2)}%) contain null in every user column.`,
        caveat: 'Blank separator lines or trailing empty rows in spreadsheets often appear as empty rows.',
        columns: [],
        affectedRowCount: emptyRowCount,
        affectedRowPct: pctOf(emptyRowCount, totalRows),
        affectedColumnCount: userCols.length,
        isApproximate: false,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: { name: 'all_user_columns_null', params: { userColumnCount: userCols.length } },
        examples,
      });
    }
  }

  // Stage 2: Numeric quantiles, MAD, histograms, and IQR/MAD outlier indicators (batched <= 25).
  emitProgress('numeric_distributions', 'Computing numeric quantiles, distributions, and outlier checks...', 35);
  const numericCols = userCols.filter((c) => isNumericType(c.type));
  const numericByCol = new Map<string, NumericProfile>();
  let actualSampleRows = sampling.sampleSize;

  const numBatches = chunkColumns(numericCols, config.batchSize);
  for (let bIdx = 0; bIdx < numBatches.length; bIdx++) {
    throwIfAborted(signal);
    const batch = numBatches[bIdx] ?? [];
    const activeBatch = batch.filter((c) => (baseByCol.get(c.name)?.nonNullCount ?? 0) > 0);

    // Populate empty numeric columns immediately
    for (const col of batch) {
      const base = baseByCol.get(col.name);
      if (!base || base.nonNullCount === 0) {
        numericByCol.set(col.name, {
          min: null,
          max: null,
          minNum: null,
          maxNum: null,
          mean: null,
          stdDev: null,
          p05: null,
          p25: null,
          median: null,
          p75: null,
          p95: null,
          iqr: null,
          mad: null,
          quantilesAreSampled: sampling.mode === 'sampled',
          histogram: [],
          histogramBinningMethod: 'none',
          outlierSummary: null,
        });
      }
    }
    if (activeBatch.length === 0) continue;

    const qRow = firstRow(await conn.query(buildQuantilesBatchSql({ fromSql, columns: activeBatch, sampling })));
    actualSampleRows = toInt(qRow._sample_rows, sampling.sampleSize);

    const medMap = new Map<
      string,
      {
        p05: number | null;
        p25: number | null;
        median: number | null;
        p75: number | null;
        p95: number | null;
        iqr: number | null;
      }
    >();
    const madInputs: Array<{ name: string; median: number }> = [];

    activeBatch.forEach((col, i) => {
      const p = `c${i}`;
      const p05 = toNullableNum(qRow[`${p}_p05`]);
      const p25 = toNullableNum(qRow[`${p}_p25`]);
      const median = toNullableNum(qRow[`${p}_p50`]);
      const p75 = toNullableNum(qRow[`${p}_p75`]);
      const p95 = toNullableNum(qRow[`${p}_p95`]);
      const iqr = p25 !== null && p75 !== null ? p75 - p25 : null;
      medMap.set(col.name, { p05, p25, median, p75, p95, iqr });
      if (median !== null) madInputs.push({ name: col.name, median });
    });

    const madMap = new Map<string, number | null>();
    if (madInputs.length > 0) {
      throwIfAborted(signal);
      const madRow = firstRow(await conn.query(buildMadBatchSql({ fromSql, items: madInputs, sampling })));
      madInputs.forEach((item, i) => {
        madMap.set(item.name, toNullableNum(madRow[`c${i}_mad`]));
      });
    }

    // Outlier checks on non-identifier numeric columns
    const outlierInputs: Array<{
      col: VersionColumnSchema;
      median: number;
      iqrLower: number | null;
      iqrUpper: number | null;
      mad: number | null;
    }> = [];
    for (const col of activeBatch) {
      const q = medMap.get(col.name);
      const mad = madMap.get(col.name) ?? null;
      if (!q || q.median === null || col.role === 'identifier') continue;
      const iqrLower = q.p25 !== null && q.iqr !== null && q.iqr > 0 ? q.p25 - 1.5 * q.iqr : null;
      const iqrUpper = q.p75 !== null && q.iqr !== null && q.iqr > 0 ? q.p75 + 1.5 * q.iqr : null;
      if ((iqrLower !== null && iqrUpper !== null) || (mad !== null && mad > 0)) {
        outlierInputs.push({ col, median: q.median, iqrLower, iqrUpper, mad });
      }
    }

    const outlierCounts = new Map<string, { iqrCount: number; madCount: number }>();
    if (outlierInputs.length > 0) {
      throwIfAborted(signal);
      const outRow = firstRow(
        await conn.query(
          buildOutlierCountsBatchSql({
            fromSql,
            items: outlierInputs.map((o) => ({
              name: o.col.name,
              median: o.median,
              iqrLower: o.iqrLower,
              iqrUpper: o.iqrUpper,
              mad: o.mad,
            })),
            sampling,
          }),
        ),
      );
      outlierInputs.forEach((o, i) => {
        outlierCounts.set(o.col.name, {
          iqrCount: toInt(outRow[`c${i}_iqr_cnt`]),
          madCount: toInt(outRow[`c${i}_mad_cnt`]),
        });
      });
    }

    // Histograms & outlier examples per active numeric column
    for (const col of activeBatch) {
      throwIfAborted(signal);
      const base = baseByCol.get(col.name);
      const q = medMap.get(col.name);
      if (!base || !q) continue;
      const mad = madMap.get(col.name) ?? null;

      let histogram = buildHistogramBinsFromCounts({
        minNum: base.minNum ?? 0,
        maxNum: base.maxNum ?? 0,
        binCount: 0,
        countsByIdx: new Map(),
        totalNonNull: 0,
      });
      let histMethod: 'equal_width_fd' | 'single_value' | 'none' = 'none';

      if (base.minNum !== null && base.maxNum !== null) {
        const sampleNn =
          sampling.mode === 'sampled'
            ? Math.max(1, Math.round(base.nonNullCount * sampling.samplingFraction))
            : base.nonNullCount;
        const plan = chooseHistogramBinCount({
          minNum: base.minNum,
          maxNum: base.maxNum,
          iqr: q.iqr,
          sampleNonNullCount: sampleNn,
        });
        histMethod = plan.method;
        if (plan.method === 'single_value') {
          histogram = buildHistogramBinsFromCounts({
            minNum: base.minNum,
            maxNum: base.maxNum,
            binCount: 1,
            countsByIdx: new Map([[0, sampleNn]]),
            totalNonNull: sampleNn,
          });
        } else if (plan.method === 'equal_width_fd' && plan.binCount >= 2) {
          const histTable = await conn.query(
            buildHistogramSql({
              fromSql,
              columnName: col.name,
              minNum: base.minNum,
              maxNum: base.maxNum,
              binCount: plan.binCount,
              sampling,
            }),
          );
          const countsByIdx = new Map<number, number>();
          let histTotal = 0;
          for (const hr of histTable.toArray()) {
            const j = hr.toJSON();
            const idx = toInt(j.bin_idx);
            const cnt = toInt(j.cnt);
            countsByIdx.set(idx, cnt);
            histTotal += cnt;
          }
          histogram = buildHistogramBinsFromCounts({
            minNum: base.minNum,
            maxNum: base.maxNum,
            binCount: plan.binCount,
            countsByIdx,
            totalNonNull: histTotal,
          });
        }
      }

      const iqrLower = q.p25 !== null && q.iqr !== null && q.iqr > 0 ? q.p25 - 1.5 * q.iqr : null;
      const iqrUpper = q.p75 !== null && q.iqr !== null && q.iqr > 0 ? q.p75 + 1.5 * q.iqr : null;
      const counts = outlierCounts.get(col.name);
      const outlierSummary =
        col.role === 'identifier'
          ? {
              iqrLowerFence: null,
              iqrUpperFence: null,
              iqrCount: 0,
              madThreshold: MAD_Z_THRESHOLD,
              madCount: 0,
              evaluatedOnSample: sampling.mode === 'sampled',
              skippedReason: 'Skipped for identifier columns.',
            }
          : {
              iqrLowerFence: iqrLower,
              iqrUpperFence: iqrUpper,
              iqrCount: counts?.iqrCount ?? 0,
              madThreshold: MAD_Z_THRESHOLD,
              madCount: counts?.madCount ?? 0,
              evaluatedOnSample: sampling.mode === 'sampled',
              ...(iqrLower === null && (mad === null || mad === 0)
                ? { skippedReason: 'IQR and MAD are zero (low spread); outlier fences are undefined.' }
                : {}),
            };

      numericByCol.set(col.name, {
        min: base.minStr,
        max: base.maxStr,
        minNum: base.minNum,
        maxNum: base.maxNum,
        mean: base.mean,
        stdDev: base.stdDev,
        p05: q.p05,
        p25: q.p25,
        median: q.median,
        p75: q.p75,
        p95: q.p95,
        iqr: q.iqr,
        mad,
        quantilesAreSampled: sampling.mode === 'sampled',
        histogram,
        histogramBinningMethod: histMethod,
        outlierSummary,
      });

      const flaggedCount = Math.max(outlierSummary.iqrCount, outlierSummary.madCount);
      if (col.role !== 'identifier' && flaggedCount > 0 && q.median !== null) {
        const exTable = await conn.query(
          buildOutlierExamplesSql({
            fromSql,
            columnName: col.name,
            median: q.median,
            iqrLower,
            iqrUpper,
            mad,
            sampling,
            maxExamples: config.maxExamplesPerIssue,
          }),
        );
        const examples: IssueExample[] = exTable.toArray().map((r) => {
          const j = r.toJSON();
          const numVal = toNullableNum(j.num_val);
          const madZ = toNullableNum(j.mad_z);
          const notes: string[] = [];
          if (numVal !== null && iqrLower !== null && iqrUpper !== null) {
            if (numVal < iqrLower) notes.push(`below IQR fence (${iqrLower.toFixed(2)})`);
            if (numVal > iqrUpper) notes.push(`above IQR fence (${iqrUpper.toFixed(2)})`);
          }
          if (madZ !== null && madZ > MAD_Z_THRESHOLD) {
            notes.push(`MAD robust z = ${madZ.toFixed(2)}`);
          }
          return {
            rowId: toInt(j._dm_row_id),
            srcRef: toNullableStr(j._dm_src_ref),
            value: toNullableStr(j.raw_val),
            detail: notes.length > 0 ? notes.join('; ') : 'Flagged as outlier candidate',
          };
        });
        const denom = sampling.mode === 'sampled' ? Math.max(1, actualSampleRows) : Math.max(1, totalRows);
        issues.push({
          id: `iss_outliers_${col.name}`,
          kind: 'numeric_outliers',
          category: 'distribution',
          classification: 'anomaly_indicator',
          severity: 'info',
          title: `Potential numeric outliers in ${col.name}`,
          description:
            `Flagged ${outlierSummary.iqrCount.toLocaleString('en-US')} value${outlierSummary.iqrCount === 1 ? '' : 's'} by Tukey 1.5x IQR ` +
            `and ${outlierSummary.madCount.toLocaleString('en-US')} by modified MAD z-score (> ${MAD_Z_THRESHOLD}). ` +
            'These values are flagged for review and are not classified as errors.',
          caveat:
            'Skewed distributions (such as order revenue or enterprise transactions) often contain legitimate extreme values. Verify against domain expectations before filtering or capping.',
          columns: [col.name],
          affectedRowCount: flaggedCount,
          affectedRowPct: pctOf(flaggedCount, denom),
          affectedColumnCount: 1,
          isApproximate: sampling.mode === 'sampled',
          evaluationScope: sampling.mode === 'sampled' ? 'deterministic_sample' : 'full_dataset',
          sampleSize: sampling.mode === 'sampled' ? actualSampleRows : totalRows,
          method: {
            name: 'tukey_iqr_and_robust_mad',
            params: {
              iqrMultiplier: 1.5,
              iqrLowerFence: iqrLower,
              iqrUpperFence: iqrUpper,
              madConsistency: MAD_CONSISTENCY,
              madThreshold: MAD_Z_THRESHOLD,
              median: q.median,
              mad,
            },
          },
          examples,
        });
      }
    }
  }

  // Stage 3: Text pattern checks (whitespace, category variants, fuzzy suggestions, mixed numeric/dates)
  emitProgress('text_patterns', 'Scanning text formatting, category consistency, and format patterns...', 55);
  const textCols = userCols.filter((c) => c.type === 'text');
  const textPatternByCol = new Map<string, RawTextPatternStats>();
  const textBatches = chunkColumns(textCols, config.batchSize);

  for (const batch of textBatches) {
    throwIfAborted(signal);
    const nonEmptyBatch = batch.filter((c) => (baseByCol.get(c.name)?.nonNullCount ?? 0) > 0);
    if (nonEmptyBatch.length === 0) continue;
    const row = firstRow(await conn.query(buildTextPatternsBatchSql({ fromSql, columns: nonEmptyBatch, sampling })));
    nonEmptyBatch.forEach((col, i) => {
      const p = `c${i}`;
      textPatternByCol.set(col.name, {
        sampleNonNull: toInt(row[`${p}_snn`]),
        leadingTrailingWhitespaceCount: toInt(row[`${p}_ws`]),
        numericLikeCount: toInt(row[`${p}_numlike`]),
        isoShapeCount: toInt(row[`${p}_iso_shape`]),
        isoInvalidCount: toInt(row[`${p}_iso_invalid`]),
        slashShapeCount: toInt(row[`${p}_slash_shape`]),
        slashInvalidCount: toInt(row[`${p}_slash_invalid`]),
        dashDmyShapeCount: toInt(row[`${p}_dashdmy_shape`]),
        dashDmyInvalidCount: toInt(row[`${p}_dashdmy_invalid`]),
        structuredIdMatchCount: toInt(row[`${p}_idpat`]),
      });
    });
  }

  // Evaluate column profiles, top values, identifier hints, and per-column issues
  const columnProfiles: ColumnProfile[] = [];
  const autoIdentifierColumns: string[] = [];

  for (let cIdx = 0; cIdx < userCols.length; cIdx++) {
    throwIfAborted(signal);
    const col = userCols[cIdx];
    if (!col) continue;
    const base = baseByCol.get(col.name);
    if (!base) continue;
    const textPat = textPatternByCol.get(col.name);
    const castFailures = version.castFailuresByColumn[col.name] ?? 0;

    // Top 10 values (over active sample)
    let topValues: TopValueEntry[] = [];
    let otherCount = 0;
    let sampleExamples: string[] = [];
    if (base.nonNullCount > 0) {
      const topTable = await conn.query(buildTopValuesSql({ fromSql, col, sampling, limit: 10 }));
      const sampleNnDenom =
        sampling.mode === 'sampled'
          ? Math.max(1, Math.round(base.nonNullCount * sampling.samplingFraction))
          : base.nonNullCount;
      let topSum = 0;
      topValues = topTable.toArray().map((r) => {
        const j = r.toJSON();
        const cnt = toInt(j.cnt);
        topSum += cnt;
        return {
          value: String(j.val ?? ''),
          count: cnt,
          pct: pctOf(cnt, sampleNnDenom),
        };
      });
      otherCount = Math.max(0, sampleNnDenom - topSum);
      sampleExamples = topValues.slice(0, 5).map((t) => t.value);
    }

    const identifierHint = evaluateIdentifierHint({
      col,
      nonNullCount: base.nonNullCount,
      distinctCount: base.distinctCount,
      minLength: base.minLength,
      maxLength: base.maxLength,
      structuredIdMatchCount: textPat?.structuredIdMatchCount ?? 0,
      sampleNonNullCount: textPat?.sampleNonNull ?? 0,
    });

    if (col.role === 'identifier' || identifierHint.isLikelyIdentifier) {
      autoIdentifierColumns.push(col.name);
    }

    const textProfile: TextProfile | null =
      col.type === 'text'
        ? {
            minLength: base.minLength,
            maxLength: base.maxLength,
            avgLength: base.avgLength,
            leadingTrailingWhitespaceCount: textPat?.leadingTrailingWhitespaceCount ?? 0,
            whitespaceIsSampled: sampling.mode === 'sampled',
          }
        : null;

    const temporalProfile: TemporalProfile | null = isTemporalType(col.type)
      ? {
          minDate: base.minDate,
          maxDate: base.maxDate,
          spanDays: base.spanDays,
          futureDateCount: base.futureDateCount,
          implausiblePastDateCount: base.implausiblePastDateCount,
        }
      : null;

    const colProfile: ColumnProfile = {
      name: col.name,
      originalHeader: col.originalHeader,
      type: coerceColumnType(col.type),
      sqlType: col.sqlType ?? col.type,
      role: coerceSemanticRole(col.role),
      totalRows,
      nonNullCount: base.nonNullCount,
      nullCount: base.nullCount,
      nullPct: pctOf(base.nullCount, totalRows),
      emptyStringCount: base.emptyStringCount,
      whitespaceOnlyCount: base.whitespaceOnlyCount,
      distinctCount: base.distinctCount,
      uniquenessPct: base.nonNullCount > 0 ? pctOf(base.distinctCount, base.nonNullCount) : null,
      distinctIsApproximate: sampling.approximateDistinct,
      distinctMethod: sampling.approximateDistinct ? 'hll_approx' : 'exact',
      castFailureCount: castFailures,
      numeric: numericByCol.get(col.name) ?? null,
      text: textProfile,
      temporal: temporalProfile,
      topValues,
      otherCount,
      topValuesAreSampled: sampling.mode === 'sampled',
      sampleExamples,
      identifierHint,
    };
    columnProfiles.push(colProfile);

    // Issue: All-null column vs Missing values
    if (totalRows > 0 && base.nonNullCount === 0) {
      issues.push({
        id: `iss_all_null_${col.name}`,
        kind: 'all_null_column',
        category: 'completeness',
        classification: 'quality_issue',
        severity: 'medium',
        title: `All values missing in ${col.name}`,
        description: `Column ${col.name} contains null in all ${totalRows.toLocaleString('en-US')} rows.`,
        caveat: 'Optional notes or unused spreadsheet columns are sometimes intentionally blank.',
        columns: [col.name],
        affectedRowCount: totalRows,
        affectedRowPct: 100,
        affectedColumnCount: 1,
        isApproximate: false,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: { name: 'all_null_column_check', params: {} },
        examples: [],
      });
    } else if (base.nullCount > 0) {
      const nullExamplesTable = await conn.query(
        buildNullExamplesSql({ fromSql, columnName: col.name, maxExamples: config.maxExamplesPerIssue }),
      );
      const examples: IssueExample[] = nullExamplesTable.toArray().map((r) => {
        const j = r.toJSON();
        return {
          rowId: toInt(j._dm_row_id),
          srcRef: toNullableStr(j._dm_src_ref),
          value: null,
          detail: 'Missing value (NULL)',
        };
      });
      const nullPct = pctOf(base.nullCount, totalRows);
      issues.push({
        id: `iss_missing_${col.name}`,
        kind: 'missing_values',
        category: 'completeness',
        classification: 'quality_issue',
        severity: nullPct >= 20 ? 'medium' : 'low',
        title: `Missing values in ${col.name} (${base.nullCount.toLocaleString('en-US')})`,
        description: `${base.nullCount.toLocaleString('en-US')} of ${totalRows.toLocaleString('en-US')} rows (${nullPct.toFixed(2)}%) have a null value in ${col.name}.`,
        caveat: 'Missing values may represent optional attributes or unrecorded observations rather than errors.',
        columns: [col.name],
        affectedRowCount: base.nullCount,
        affectedRowPct: nullPct,
        affectedColumnCount: 1,
        isApproximate: false,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: { name: 'null_count_check', params: {} },
        examples,
      });
    }

    // Issue: Constant column
    if (base.nonNullCount >= 2 && base.distinctCount === 1) {
      const constVal = topValues[0]?.value ?? '';
      issues.push({
        id: `iss_constant_${col.name}`,
        kind: 'constant_column',
        category: 'structure',
        classification: 'advisory_hint',
        severity: 'low',
        title: `Constant column: ${col.name}`,
        description: `Every non-null row (${base.nonNullCount.toLocaleString('en-US')}) has the same value: "${constVal}".`,
        caveat:
          'Filtered exports (such as a single currency, status, or region slice) naturally contain constant columns.',
        columns: [col.name],
        affectedRowCount: base.nonNullCount,
        affectedRowPct: pctOf(base.nonNullCount, totalRows),
        affectedColumnCount: 1,
        isApproximate: sampling.approximateDistinct,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: { name: 'constant_column_check', params: { distinctMethod: colProfile.distinctMethod } },
        examples: [{ rowId: null, srcRef: null, value: constVal, detail: `Repeated across ${base.nonNullCount} rows` }],
      });
    }

    // Issue: Likely identifier hint (only when NOT already assigned role === 'identifier')
    if (col.role !== 'identifier' && identifierHint.isLikelyIdentifier) {
      issues.push({
        id: `iss_likely_id_${col.name}`,
        kind: 'likely_identifier',
        category: 'structure',
        classification: 'advisory_hint',
        severity: 'info',
        title: `Likely identifier column: ${col.name}`,
        description: `${col.name} behaves like an identifier (${identifierHint.reasons.join(' ')}). Aggregating or averaging identifiers is usually meaningless.`,
        caveat:
          'High-cardinality codes or free-text fields can resemble identifiers. Review before changing semantic roles.',
        columns: [col.name],
        affectedRowCount: base.nonNullCount,
        affectedRowPct: pctOf(base.nonNullCount, totalRows),
        affectedColumnCount: 1,
        isApproximate: sampling.approximateDistinct,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: { name: 'identifier_heuristic', params: { reasons: identifierHint.reasons } },
        examples: sampleExamples.slice(0, 3).map((v) => ({
          rowId: null,
          srcRef: null,
          value: v,
          detail: 'Representative distinct value',
        })),
      });
    }

    // Issue: M1 import cast failures (invalid numbers / dates / booleans captured in sidecar)
    if (castFailures > 0) {
      const examples = params.sidecarFromSql
        ? await querySidecarExamplesByColumn({
            conn,
            sidecarFromSql: params.sidecarFromSql,
            columnName: col.name,
            maxExamples: config.maxExamplesPerIssue,
          })
        : [];
      const isDateCol = isTemporalType(col.type);
      issues.push({
        id: isDateCol ? `iss_cast_dates_${col.name}` : `iss_cast_type_${col.name}`,
        kind: isDateCol ? 'mixed_or_invalid_dates' : 'type_mismatch_or_invalid_number',
        category: 'validity',
        classification: 'quality_issue',
        severity: 'medium',
        title: isDateCol
          ? `Invalid or unparseable dates in ${col.name} (${castFailures.toLocaleString('en-US')})`
          : `Type cast failures in ${col.name} (${castFailures.toLocaleString('en-US')})`,
        description: `${castFailures.toLocaleString('en-US')} cell${castFailures === 1 ? '' : 's'} in ${col.name} could not be parsed as ${col.type} during import and were stored as null while preserving raw text in the failure sidecar.`,
        caveat:
          'Check the original raw text examples to confirm whether these represent formatting variants or invalid source entries.',
        columns: [col.name],
        affectedRowCount: castFailures,
        affectedRowPct: pctOf(castFailures, totalRows),
        affectedColumnCount: 1,
        isApproximate: false,
        evaluationScope: 'sidecar',
        sampleSize: totalRows,
        method: { name: 'import_sidecar_cast_failures', params: { targetType: col.type } },
        examples,
      });
    }

    // Issue: Temporal future / implausible past dates
    if (isTemporalType(col.type) && (base.futureDateCount > 0 || base.implausiblePastDateCount > 0)) {
      const anomCount = base.futureDateCount + base.implausiblePastDateCount;
      const exTable = await conn.query(
        buildTemporalAnomalyExamplesSql({
          fromSql,
          columnName: col.name,
          colType: col.type === 'datetime' ? 'datetime' : 'date',
          asOfDate: config.asOfDate,
          maxExamples: config.maxExamplesPerIssue,
        }),
      );
      const examples: IssueExample[] = exTable.toArray().map((r) => {
        const j = r.toJSON();
        const kind = String(j.anomaly_kind ?? '');
        return {
          rowId: toInt(j._dm_row_id),
          srcRef: toNullableStr(j._dm_src_ref),
          value: toNullableStr(j.val),
          detail:
            kind === 'future'
              ? `After asOfDate (${config.asOfDate})`
              : `Before ${IMPLAUSIBLE_MIN_DATE} (implausible historical date)`,
        };
      });
      const parts: string[] = [];
      if (base.futureDateCount > 0) {
        parts.push(`${base.futureDateCount.toLocaleString('en-US')} after ${config.asOfDate}`);
      }
      if (base.implausiblePastDateCount > 0) {
        parts.push(`${base.implausiblePastDateCount.toLocaleString('en-US')} before ${IMPLAUSIBLE_MIN_DATE}`);
      }
      issues.push({
        id: `iss_temporal_range_${col.name}`,
        kind: 'implausible_or_future_dates',
        category: 'validity',
        classification: 'anomaly_indicator',
        severity: base.implausiblePastDateCount > 0 ? 'medium' : 'info',
        title: `Future or implausible dates in ${col.name} (${anomCount.toLocaleString('en-US')})`,
        description: `Found ${parts.join(' and ')} in ${col.name} (evaluated against asOfDate ${config.asOfDate}).`,
        caveat:
          'Scheduled deliveries, contract expirations, or forecasts legitimately contain future dates; historical archives can predate 1900.',
        columns: [col.name],
        affectedRowCount: anomCount,
        affectedRowPct: pctOf(anomCount, totalRows),
        affectedColumnCount: 1,
        isApproximate: false,
        evaluationScope: 'full_dataset',
        sampleSize: totalRows,
        method: {
          name: 'temporal_bounds_check',
          params: { asOfDate: config.asOfDate, minPlausibleDate: IMPLAUSIBLE_MIN_DATE },
        },
        examples,
      });
    }

    // Text-specific detectors
    if (col.type === 'text' && textPat && textPat.sampleNonNull > 0) {
      const scopeDenom = sampling.mode === 'sampled' ? Math.max(1, actualSampleRows) : Math.max(1, totalRows);
      const evalScope = sampling.mode === 'sampled' ? 'deterministic_sample' : 'full_dataset';
      const evalSampleSize = sampling.mode === 'sampled' ? actualSampleRows : totalRows;

      // 1. Leading / trailing whitespace
      if (textPat.leadingTrailingWhitespaceCount > 0) {
        const wsTable = await conn.query(
          buildWhitespaceExamplesSql({
            fromSql,
            columnName: col.name,
            sampling,
            maxExamples: config.maxExamplesPerIssue,
          }),
        );
        const examples: IssueExample[] = wsTable.toArray().map((r) => {
          const j = r.toJSON();
          const raw = String(j.val ?? '');
          return {
            rowId: toInt(j._dm_row_id),
            srcRef: toNullableStr(j._dm_src_ref),
            value: raw,
            detail: `Visualized whitespace: "${visualizeWhitespace(raw)}"`,
          };
        });
        issues.push({
          id: `iss_whitespace_${col.name}`,
          kind: 'leading_trailing_whitespace',
          category: 'consistency',
          classification: 'quality_issue',
          severity: 'low',
          title: `Leading or trailing whitespace in ${col.name} (${textPat.leadingTrailingWhitespaceCount.toLocaleString('en-US')})`,
          description: `${textPat.leadingTrailingWhitespaceCount.toLocaleString('en-US')} text value${textPat.leadingTrailingWhitespaceCount === 1 ? '' : 's'} in ${col.name} have extra leading or trailing spaces. Original values were preserved on import.`,
          caveat: 'Extra spaces can split identical categories during grouping or joins.',
          columns: [col.name],
          affectedRowCount: textPat.leadingTrailingWhitespaceCount,
          affectedRowPct: pctOf(textPat.leadingTrailingWhitespaceCount, scopeDenom),
          affectedColumnCount: 1,
          isApproximate: sampling.mode === 'sampled',
          evaluationScope: evalScope,
          sampleSize: evalSampleSize,
          method: { name: 'trim_equality_check', params: {} },
          examples,
        });
      }

      // 2. Category case/whitespace variants & optional fuzzy suggestions (non-identifier text with <= 250 distinct)
      if (
        col.role !== 'identifier' &&
        !identifierHint.isLikelyIdentifier &&
        base.distinctCount >= 2 &&
        base.distinctCount <= 250
      ) {
        const varTable = await conn.query(
          buildCategoryVariantsSql({ fromSql, columnName: col.name, sampling, maxGroups: 10 }),
        );
        const varRows = varTable.toArray().map((r) => r.toJSON());
        if (varRows.length > 0) {
          const byNorm = new Map<string, Array<{ raw: string; cnt: number; rowId: number; srcRef: string | null }>>();
          for (const vr of varRows) {
            const norm = String(vr.norm_val ?? '');
            const list = byNorm.get(norm) ?? [];
            list.push({
              raw: String(vr.raw_val ?? ''),
              cnt: toInt(vr.cnt),
              rowId: toInt(vr.first_row_id),
              srcRef: toNullableStr(vr.first_src_ref),
            });
            byNorm.set(norm, list);
          }
          let affected = 0;
          const examples: IssueExample[] = [];
          for (const [norm, variants] of byNorm) {
            const groupSum = variants.reduce((s, v) => s + v.cnt, 0);
            affected += groupSum;
            if (examples.length < config.maxExamplesPerIssue) {
              const first = variants[0];
              if (!first) continue;
              const spellingList = variants.map((v) => `"${visualizeWhitespace(v.raw)}" (${v.cnt})`).join(', ');
              examples.push({
                rowId: first.rowId,
                srcRef: first.srcRef,
                value: norm,
                detail: `Variants: ${spellingList}`,
              });
            }
          }
          issues.push({
            id: `iss_cat_variants_${col.name}`,
            kind: 'category_variants',
            category: 'consistency',
            classification: 'quality_issue',
            severity: 'medium',
            title: `Inconsistent category casing or spacing in ${col.name} (${byNorm.size} group${byNorm.size === 1 ? '' : 's'})`,
            description: `Found ${byNorm.size} category label group${byNorm.size === 1 ? '' : 's'} in ${col.name} that differ only by letter case or surrounding whitespace.`,
            caveat: 'Case-sensitive codes or acronyms may intentionally differ in casing.',
            columns: [col.name],
            affectedRowCount: affected,
            affectedRowPct: pctOf(affected, scopeDenom),
            affectedColumnCount: 1,
            isApproximate: sampling.mode === 'sampled',
            evaluationScope: evalScope,
            sampleSize: evalSampleSize,
            method: { name: 'lower_trim_group_collision', params: { distinctCap: 250 } },
            examples,
          });
        }

        if (config.enableFuzzyCategorySuggestions && base.distinctCount <= 100) {
          const fuzzyTable = await conn.query(
            buildFuzzyCategorySuggestionsSql({
              fromSql,
              columnName: col.name,
              sampling,
              maxPairs: config.maxExamplesPerIssue,
            }),
          );
          const fuzzyRows = fuzzyTable.toArray().map((r) => r.toJSON());
          if (fuzzyRows.length > 0) {
            const seenRows = new Set<string>();
            let affected = 0;
            const examples: IssueExample[] = [];
            for (const fr of fuzzyRows) {
              const valA = String(fr.val_a ?? '');
              const valB = String(fr.val_b ?? '');
              const cntA = toInt(fr.cnt_a);
              const cntB = toInt(fr.cnt_b);
              const jw = toNullableNum(fr.jw_sim) ?? 0;
              const dl = toInt(fr.dl_dist);
              if (!seenRows.has(valA)) {
                seenRows.add(valA);
                affected += cntA;
              }
              if (!seenRows.has(valB)) {
                seenRows.add(valB);
                affected += cntB;
              }
              examples.push({
                rowId: toInt(fr.row_b),
                srcRef: toNullableStr(fr.ref_b),
                value: `${valA} / ${valB}`,
                detail: `Near-duplicate suggestion: "${valA}" (${cntA}) vs "${valB}" (${cntB}) [Jaro-Winkler ${jw.toFixed(2)}, edit distance ${dl}]`,
              });
            }
            issues.push({
              id: `iss_fuzzy_cat_${col.name}`,
              kind: 'fuzzy_category_suggestion',
              category: 'consistency',
              classification: 'advisory_hint',
              severity: 'info',
              title: `Possible near-duplicate categories in ${col.name} (${fuzzyRows.length} pair${fuzzyRows.length === 1 ? '' : 's'})`,
              description: `Suggested ${fuzzyRows.length} similar spelling pair${fuzzyRows.length === 1 ? '' : 's'} in ${col.name} using Jaro-Winkler and Damerau-Levenshtein distance. Suggestions require manual review.`,
              caveat:
                'Distinct real-world names or labels often share similar spellings. Never merge fuzzy suggestions automatically.',
              columns: [col.name],
              affectedRowCount: affected,
              affectedRowPct: pctOf(affected, scopeDenom),
              affectedColumnCount: 1,
              isApproximate: sampling.mode === 'sampled',
              evaluationScope: evalScope,
              sampleSize: evalSampleSize,
              method: {
                name: 'duckdb_jaro_winkler_damerau_levenshtein',
                params: { minJaroWinkler: 0.88, maxDamerauLevenshtein: 2, distinctCap: 100 },
              },
              examples,
            });
          }
        }
      }

      // 3. Mixed numeric / invalid numeric strings inside a text column
      if (col.role !== 'identifier' && !identifierHint.isLikelyIdentifier && textPat.sampleNonNull >= 4) {
        const numRatio = textPat.numericLikeCount / textPat.sampleNonNull;
        const nonNumericCount = textPat.sampleNonNull - textPat.numericLikeCount;
        if (textPat.numericLikeCount >= 3 && nonNumericCount >= 1 && numRatio >= 0.55) {
          const exTable = await conn.query(
            buildNonNumericTextExamplesSql({
              fromSql,
              columnName: col.name,
              sampling,
              maxExamples: config.maxExamplesPerIssue,
            }),
          );
          const examples: IssueExample[] = exTable.toArray().map((r) => {
            const j = r.toJSON();
            return {
              rowId: toInt(j._dm_row_id),
              srcRef: toNullableStr(j._dm_src_ref),
              value: toNullableStr(j.val),
              detail: 'Non-numeric string inside predominantly numeric text column',
            };
          });
          issues.push({
            id: `iss_mixed_num_${col.name}`,
            kind: 'type_mismatch_or_invalid_number',
            category: 'validity',
            classification: 'quality_issue',
            severity: 'medium',
            title: `Mixed numeric and text values in ${col.name} (${nonNumericCount.toLocaleString('en-US')})`,
            description: `${(numRatio * 100).toFixed(1)}% of non-null values in ${col.name} look numeric, while ${nonNumericCount.toLocaleString('en-US')} value${nonNumericCount === 1 ? '' : 's'} cannot be parsed as numbers.`,
            caveat:
              'Columns intentionally mixing numeric codes with status labels (such as "TBD" or "HOLD") will trigger this check.',
            columns: [col.name],
            affectedRowCount: nonNumericCount,
            affectedRowPct: pctOf(nonNumericCount, scopeDenom),
            affectedColumnCount: 1,
            isApproximate: sampling.mode === 'sampled',
            evaluationScope: evalScope,
            sampleSize: evalSampleSize,
            method: {
              name: 'text_numeric_ratio_mismatch',
              params: { minNumericRatio: 0.55, observedRatio: Number(numRatio.toFixed(4)) },
            },
            examples,
          });
        }
      }

      // 4. Mixed date formats or invalid calendar dates in a text column
      if (col.role !== 'identifier' && textPat.sampleNonNull >= 3) {
        const formatFamilies =
          (textPat.isoShapeCount > 0 ? 1 : 0) +
          (textPat.slashShapeCount > 0 ? 1 : 0) +
          (textPat.dashDmyShapeCount > 0 ? 1 : 0);
        const totalDateShaped = textPat.isoShapeCount + textPat.slashShapeCount + textPat.dashDmyShapeCount;
        const totalInvalidDate = textPat.isoInvalidCount + textPat.slashInvalidCount + textPat.dashDmyInvalidCount;
        const unparseableOther = textPat.sampleNonNull - totalDateShaped;
        const dateShapedRatio = totalDateShaped / textPat.sampleNonNull;

        const hasMixedFormats = formatFamilies >= 2 && totalDateShaped >= 2;
        const hasInvalidCalendar = totalInvalidDate > 0;
        const hasDateWithUnparseable = dateShapedRatio >= 0.4 && unparseableOther >= 1;

        if (hasMixedFormats || hasInvalidCalendar || hasDateWithUnparseable) {
          const exTable = await conn.query(
            buildMixedOrInvalidDateExamplesSql({
              fromSql,
              columnName: col.name,
              sampling,
              maxExamples: config.maxExamplesPerIssue,
            }),
          );
          const examples: IssueExample[] = exTable.toArray().map((r) => {
            const j = r.toJSON();
            const dk = String(j.date_kind ?? '');
            const labelMap: Record<string, string> = {
              invalid_iso_date: 'Invalid calendar date (YYYY-MM-DD)',
              invalid_slash_date: 'Invalid calendar date (slash format)',
              invalid_dash_date: 'Invalid calendar date (dash format)',
              iso_format: 'ISO format (YYYY-MM-DD)',
              slash_format: 'Slash date format (MM/DD or DD/MM)',
              dash_dmy_format: 'Dash DMY/MDY date format',
              unparseable_text: 'Non-date text in date-like column',
            };
            return {
              rowId: toInt(j._dm_row_id),
              srcRef: toNullableStr(j._dm_src_ref),
              value: toNullableStr(j.val),
              detail: labelMap[dk] ?? dk,
            };
          });
          const affectedCount = hasMixedFormats ? textPat.sampleNonNull : totalInvalidDate + unparseableOther;
          const details: string[] = [];
          if (hasMixedFormats) details.push(`${formatFamilies} distinct date string formats`);
          if (totalInvalidDate > 0)
            details.push(`${totalInvalidDate} invalid calendar date${totalInvalidDate === 1 ? '' : 's'}`);
          if (hasDateWithUnparseable)
            details.push(`${unparseableOther} non-date text value${unparseableOther === 1 ? '' : 's'}`);

          issues.push({
            id: `iss_mixed_dates_${col.name}`,
            kind: 'mixed_or_invalid_dates',
            category: 'validity',
            classification: 'quality_issue',
            severity: 'medium',
            title: `Mixed or invalid date formats in ${col.name}`,
            description: `Detected ${details.join(', ')} in text column ${col.name}.`,
            caveat:
              'Columns storing free-text schedules or mixed notes alongside dates may legitimately contain non-date strings.',
            columns: [col.name],
            affectedRowCount: affectedCount,
            affectedRowPct: pctOf(affectedCount, scopeDenom),
            affectedColumnCount: 1,
            isApproximate: sampling.mode === 'sampled',
            evaluationScope: evalScope,
            sampleSize: evalSampleSize,
            method: {
              name: 'text_date_pattern_and_strptime_check',
              params: {
                isoShapeCount: textPat.isoShapeCount,
                slashShapeCount: textPat.slashShapeCount,
                dashDmyShapeCount: textPat.dashDmyShapeCount,
                invalidCalendarCount: totalInvalidDate,
              },
            },
            examples,
          });
        }
      }
    }
  }

  // Stage 4: Collision-safe exact duplicate rows + identifier uniqueness + user-selected key checks
  emitProgress('duplicates_and_keys', 'Checking exact duplicate rows and key uniqueness...', 78);
  let exactDuplicateRowCount = 0;
  let exactDuplicateGroupCount = 0;
  let exactDuplicateInvolvedRows = 0;
  let exactDuplicateStatus: 'exact' | 'skipped_memory_guard' = 'exact';

  if (userCols.length > 0 && totalRows >= 2) {
    throwIfAborted(signal);
    const dupSql = buildCollisionSafeDuplicatesSql({
      fromSql,
      keyColumns: userCols.map((c) => c.name),
      ignoreAllNullKeys: false,
      maxExampleGroups: config.maxExamplesPerIssue,
      ...(params.duplicateHashExprOverride ? { hashExprOverride: params.duplicateHashExprOverride } : {}),
    });
    try {
      const sRow = firstRow(await conn.query(dupSql.summarySql));
      exactDuplicateGroupCount = toInt(sRow.group_cnt);
      exactDuplicateInvolvedRows = toInt(sRow.involved_rows);
      exactDuplicateRowCount = toInt(sRow.extra_rows);

      if (exactDuplicateRowCount > 0) {
        const exTable = await conn.query(dupSql.examplesSql);
        const examples: IssueExample[] = exTable.toArray().map((r) => {
          const j = r.toJSON();
          const cnt = toInt(j.dup_cnt);
          return {
            rowId: toInt(j.first_row_id),
            srcRef: toNullableStr(j.first_src_ref),
            value: toNullableStr(j.key_preview),
            detail: `${cnt} identical rows (first: ${String(j.first_src_ref ?? 'row')}, last: ${String(j.last_src_ref ?? 'row')}; hash-prefiltered and equality-verified)`,
          };
        });
        issues.push({
          id: 'iss_exact_duplicates',
          kind: 'exact_duplicate_rows',
          category: 'uniqueness',
          classification: 'quality_issue',
          severity: 'high',
          title: `Exact duplicate rows (${exactDuplicateRowCount.toLocaleString('en-US')} extra)`,
          description:
            `Found ${exactDuplicateGroupCount.toLocaleString('en-US')} duplicate group${exactDuplicateGroupCount === 1 ? '' : 's'} involving ${exactDuplicateInvolvedRows.toLocaleString('en-US')} total rows ` +
            `(${exactDuplicateRowCount.toLocaleString('en-US')} redundant cop${exactDuplicateRowCount === 1 ? 'y' : 'ies'} across all ${userCols.length} user columns, ignoring internal provenance IDs).`,
          caveat:
            'Repeated line items without a line-level ID (such as identical anonymous transactions) can be genuine duplicates rather than ingestion errors.',
          columns: [],
          affectedRowCount: exactDuplicateRowCount,
          affectedRowPct: pctOf(exactDuplicateRowCount, totalRows),
          affectedColumnCount: userCols.length,
          isApproximate: false,
          evaluationScope: 'full_dataset',
          sampleSize: totalRows,
          method: {
            name: 'hash_prefilter_then_exact_equality_group',
            params: { columnsChecked: userCols.length, excludesProvenance: true },
          },
          examples,
        });
      }
    } catch (err) {
      if (isMemoryGuardError(err)) {
        exactDuplicateStatus = 'skipped_memory_guard';
        diagnosticWarnings.push(
          'Exact full-row duplicate check exceeded browser WebAssembly memory limits and was skipped safely.',
        );
      } else {
        throw err;
      }
    }
  }

  // Auto-identifier column uniqueness checks (single columns only; never guesses composite keys!)
  const checkedAutoCols = new Set<string>();
  for (const colName of autoIdentifierColumns) {
    if (checkedAutoCols.has(colName) || totalRows < 2) continue;
    checkedAutoCols.add(colName);
    throwIfAborted(signal);

    const keySql = buildCollisionSafeDuplicatesSql({
      fromSql,
      keyColumns: [colName],
      ignoreAllNullKeys: true,
      maxExampleGroups: config.maxExamplesPerIssue,
      ...(params.duplicateHashExprOverride ? { hashExprOverride: params.duplicateHashExprOverride } : {}),
    });
    try {
      const sRow = firstRow(await conn.query(keySql.summarySql));
      const groupCnt = toInt(sRow.group_cnt);
      const involved = toInt(sRow.involved_rows);
      const extra = toInt(sRow.extra_rows);
      keyCheckResults.push({
        columns: [colName],
        kind: 'auto_identifier',
        duplicateGroupCount: groupCnt,
        involvedRowCount: involved,
        extraDuplicateRowCount: extra,
        status: extra > 0 ? 'duplicates_found' : 'unique',
      });

      if (extra > 0) {
        const exTable = await conn.query(keySql.examplesSql);
        const examples: IssueExample[] = exTable.toArray().map((r) => {
          const j = r.toJSON();
          return {
            rowId: toInt(j.first_row_id),
            srcRef: toNullableStr(j.first_src_ref),
            value: toNullableStr(j.key_preview),
            detail: `${toInt(j.dup_cnt)} rows share this identifier (first: ${String(j.first_src_ref ?? '')}, last: ${String(j.last_src_ref ?? '')})`,
          };
        });
        issues.push({
          id: `iss_id_dups_${colName}`,
          kind: 'identifier_duplicates',
          category: 'uniqueness',
          classification: 'quality_issue',
          severity: 'high',
          title: `Duplicate identifier values in ${colName} (${extra.toLocaleString('en-US')} extra)`,
          description: `${groupCnt.toLocaleString('en-US')} non-null value${groupCnt === 1 ? '' : 's'} in identifier column ${colName} appear more than once (${involved.toLocaleString('en-US')} rows involved, ${extra.toLocaleString('en-US')} extra occurrences).`,
          caveat:
            'Foreign keys (such as customer_id in an orders table) or multi-line order IDs are legitimately repeated across rows.',
          columns: [colName],
          affectedRowCount: extra,
          affectedRowPct: pctOf(extra, totalRows),
          affectedColumnCount: 1,
          isApproximate: false,
          evaluationScope: 'full_dataset',
          sampleSize: totalRows,
          method: { name: 'identifier_column_uniqueness', params: { column: colName } },
          examples,
        });
      }
    } catch (err) {
      if (isMemoryGuardError(err)) {
        keyCheckResults.push({
          columns: [colName],
          kind: 'auto_identifier',
          duplicateGroupCount: 0,
          involvedRowCount: 0,
          extraDuplicateRowCount: 0,
          status: 'skipped_memory_guard',
        });
        diagnosticWarnings.push(`Uniqueness check for identifier column ${colName} hit memory limits and was skipped.`);
      } else {
        throw err;
      }
    }
  }

  // User-selected single or composite key uniqueness checks (explicit user configuration only)
  const validColNames = new Set(userCols.map((c) => c.name));
  const seenUserKeys = new Set<string>();
  for (const rawKeyCols of config.keyChecks) {
    const uniqueCols = Array.from(new Set(rawKeyCols)).filter((c) => validColNames.has(c));
    if (uniqueCols.length === 0) continue;
    const keySig = uniqueCols.join('\u001f');
    if (seenUserKeys.has(keySig)) continue;
    seenUserKeys.add(keySig);
    throwIfAborted(signal);

    if (totalRows < 2) {
      keyCheckResults.push({
        columns: uniqueCols,
        kind: 'user_selected',
        duplicateGroupCount: 0,
        involvedRowCount: 0,
        extraDuplicateRowCount: 0,
        status: 'unique',
      });
      continue;
    }

    const keySql = buildCollisionSafeDuplicatesSql({
      fromSql,
      keyColumns: uniqueCols,
      ignoreAllNullKeys: true,
      maxExampleGroups: config.maxExamplesPerIssue,
      ...(params.duplicateHashExprOverride ? { hashExprOverride: params.duplicateHashExprOverride } : {}),
    });
    try {
      const sRow = firstRow(await conn.query(keySql.summarySql));
      const groupCnt = toInt(sRow.group_cnt);
      const involved = toInt(sRow.involved_rows);
      const extra = toInt(sRow.extra_rows);
      keyCheckResults.push({
        columns: uniqueCols,
        kind: 'user_selected',
        duplicateGroupCount: groupCnt,
        involvedRowCount: involved,
        extraDuplicateRowCount: extra,
        status: extra > 0 ? 'duplicates_found' : 'unique',
      });

      if (extra > 0) {
        const exTable = await conn.query(keySql.examplesSql);
        const examples: IssueExample[] = exTable.toArray().map((r) => {
          const j = r.toJSON();
          return {
            rowId: toInt(j.first_row_id),
            srcRef: toNullableStr(j.first_src_ref),
            value: toNullableStr(j.key_preview),
            detail: `${toInt(j.dup_cnt)} rows share this key combination (first: ${String(j.first_src_ref ?? '')}, last: ${String(j.last_src_ref ?? '')})`,
          };
        });
        const label = uniqueCols.join(' + ');
        issues.push({
          id: `iss_user_key_${uniqueCols.join('__')}`,
          kind: 'user_key_duplicates',
          category: 'uniqueness',
          classification: 'quality_issue',
          severity: 'high',
          title: `Duplicate values for selected key (${label})`,
          description: `${groupCnt.toLocaleString('en-US')} key combination${groupCnt === 1 ? '' : 's'} across (${label}) appear more than once (${involved.toLocaleString('en-US')} rows involved, ${extra.toLocaleString('en-US')} extra rows).`,
          caveat: 'Only columns explicitly selected in the uniqueness check were evaluated.',
          columns: uniqueCols,
          affectedRowCount: extra,
          affectedRowPct: pctOf(extra, totalRows),
          affectedColumnCount: uniqueCols.length,
          isApproximate: false,
          evaluationScope: 'full_dataset',
          sampleSize: totalRows,
          method: { name: 'user_selected_key_uniqueness', params: { columns: uniqueCols } },
          examples,
        });
      }
    } catch (err) {
      if (isMemoryGuardError(err)) {
        keyCheckResults.push({
          columns: uniqueCols,
          kind: 'user_selected',
          duplicateGroupCount: 0,
          involvedRowCount: 0,
          extraDuplicateRowCount: 0,
          status: 'skipped_memory_guard',
        });
        diagnosticWarnings.push(
          `User key uniqueness check (${uniqueCols.join(' + ')}) hit memory limits and was skipped.`,
        );
      } else {
        throw err;
      }
    }
  }

  // Stage 5: Assemble factual summary, validate ProfileReport and EvidenceRecord
  emitProgress('assembling_report', 'Assembling evidence-backed quality report...', 95);
  throwIfAborted(signal);

  const sortedIssues = sortQualityIssues(issues);
  const totalColumns = userCols.length;
  const totalCells = totalRows * totalColumns;
  const totalNullCells = columnProfiles.reduce((s, c) => s + c.nullCount, 0);
  const completenessPct = totalCells > 0 ? pctOf(totalCells - totalNullCells, totalCells) : 100;
  const columnsWithNulls = columnProfiles.filter((c) => c.nullCount > 0).length;
  const allNullColumns = columnProfiles.filter((c) => totalRows > 0 && c.nonNullCount === 0).length;

  const issueCountsBySeverity = { high: 0, medium: 0, low: 0, info: 0 };
  const affectedColsSet = new Set<string>();
  for (const iss of sortedIssues) {
    issueCountsBySeverity[iss.severity] += 1;
    for (const c of iss.columns) affectedColsSet.add(c);
  }

  const createdAt = params.now ?? new Date().toISOString();
  const reportId = params.reportId ?? makeId('prof');
  const evidenceId = params.evidenceId ?? makeId('ev');
  const durationMs = Math.max(
    0,
    Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0),
  );

  const resolvedSampling: SamplingInfo = {
    ...sampling,
    sampleSize: sampling.mode === 'sampled' ? Math.min(totalRows, actualSampleRows) : totalRows,
    datasetRows: totalRows,
    samplingFraction:
      totalRows > 0
        ? Math.min(1, (sampling.mode === 'sampled' ? Math.min(totalRows, actualSampleRows) : totalRows) / totalRows)
        : 0,
  };

  const report = migrateProfileReport({
    schemaVersion: 1,
    id: reportId,
    status: 'completed',
    datasetId: params.datasetId,
    datasetName: params.datasetName,
    versionId: version.id,
    versionSeq: version.seq,
    rowChecksum: version.rowChecksum,
    source: params.source
      ? {
          sourceId: params.source.id,
          fileName: params.source.fileName,
          sha256: params.source.sha256,
        }
      : null,
    asOfDate: config.asOfDate,
    config,
    sampling: resolvedSampling,
    summary: {
      totalRows,
      totalColumns,
      totalCells,
      totalNullCells,
      completenessPct,
      columnsWithNulls,
      allNullColumns,
      emptyRowCount,
      exactDuplicateRowCount,
      exactDuplicateGroupCount,
      exactDuplicateInvolvedRows,
      exactDuplicateStatus,
      castFailureCount: version.castFailureCount,
      rejectCount: version.rejectCount,
      issueCountsBySeverity,
      totalIssues: sortedIssues.length,
      affectedColumnCount: affectedColsSet.size,
    },
    columns: columnProfiles,
    issues: sortedIssues,
    keyCheckResults,
    evidenceId,
    durationMs,
    createdAt,
    engine: {
      app: params.appVersion ?? version.engine.app,
      duckdb: engine.duckdbVersion,
    },
  });

  const excludedNulls: Record<string, number> = {};
  for (const cp of columnProfiles) {
    if (cp.nullCount > 0) excludedNulls[cp.name] = cp.nullCount;
  }

  const assumptions: string[] = [
    `Future dates evaluated strictly after asOfDate ${config.asOfDate}; implausible historical dates strictly before ${IMPLAUSIBLE_MIN_DATE}.`,
    `Exact duplicate rows compare all ${totalColumns} user columns and ignore internal provenance columns (_dm_row_id, _dm_src_ref).`,
    resolvedSampling.description,
  ];
  if (config.keyChecks.length > 0) {
    assumptions.push(
      `User-selected uniqueness checks executed on: ${config.keyChecks.map((k) => `(${k.join(' + ')})`).join(', ')}.`,
    );
  }

  const evidence = migrateEvidenceRecord({
    id: evidenceId,
    schemaVersion: 1,
    kind: 'quality',
    dataset: {
      datasetId: params.datasetId,
      versionId: version.id,
      versionSeq: version.seq,
      rowChecksum: version.rowChecksum.sha256,
      sourceFileName: params.source?.fileName ?? params.datasetName,
      sourceSha256: params.source?.sha256 ?? '',
    },
    spec: config,
    columns: userCols.map((c) => c.name),
    filters: [],
    assumptions,
    method: {
      name: 'datamind_dataset_quality_profile',
      version: PROFILER_METHOD_VERSION,
      params: {
        asOfDate: config.asOfDate,
        samplingMode: resolvedSampling.mode,
        samplingStrategy: resolvedSampling.strategy,
        stride: resolvedSampling.stride,
        approximateDistinct: resolvedSampling.approximateDistinct,
        batchSize: config.batchSize,
        keyChecks: config.keyChecks,
      },
      library: `duckdb-wasm@${engine.duckdbVersion}`,
    },
    rowCounts: {
      datasetRows: totalRows,
      afterFilters: totalRows,
      used: resolvedSampling.mode === 'sampled' ? resolvedSampling.sampleSize : totalRows,
      excludedNulls,
    },
    result: {
      shape: 'table',
      data: {
        profileId: report.id,
        totalIssues: report.summary.totalIssues,
        issueCountsBySeverity: report.summary.issueCountsBySeverity,
        completenessPct: report.summary.completenessPct,
        exactDuplicateRowCount: report.summary.exactDuplicateRowCount,
      },
      truncated: false,
    },
    diagnostics: {
      warnings: diagnosticWarnings,
      sampleSizeOk: totalRows >= 20 || totalRows === 0,
    },
    createdAt,
    engine: {
      app: params.appVersion ?? version.engine.app,
      duckdb: engine.duckdbVersion,
    },
  });

  emitProgress('assembling_report', 'Quality report ready.', 100);
  return { report, evidence };
}

export interface RunDatasetProfileParams {
  readonly metaDb: DataMindDB;
  readonly engine: ProfileEngineTarget;
  readonly dataset: DatasetRecord;
  readonly version: VersionRecord;
  readonly source?: SourceRecord | null;
  readonly projectId?: string;
  readonly config?: Partial<ProfileConfig>;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: ProfileProgressEvent) => void;
}

/**
 * Browser/OPFS entrypoint: registers the committed version Parquet (and optional sidecar)
 * inside DuckDB's serialized lock, executes `profileRelation`, releases OPFS handles in `finally`,
 * and persists the completed report + evidence + audit log in one Dexie transaction.
 * Cancelled or failed runs are NEVER stored as completed reports.
 */
export async function runAndSaveDatasetProfile(params: RunDatasetProfileParams): Promise<ProfileExecutionResult> {
  const projectId = params.projectId ?? params.dataset.projectId ?? DEFAULT_PROJECT_ID;
  const pqUri = toDuckDbOpfsUri(versionParquetSegments(projectId, params.dataset.id, params.version.id));
  const scUri = params.version.sidecarPath
    ? toDuckDbOpfsUri(versionSidecarSegments(projectId, params.dataset.id, params.version.id))
    : undefined;

  const jobId = makeId('job_prof');
  const startedAt = new Date().toISOString();
  await params.metaDb.jobs.put({
    id: jobId,
    projectId,
    kind: 'profile',
    status: 'running',
    datasetId: params.dataset.id,
    tmpPaths: [],
    startedAt,
    updatedAt: startedAt,
  });

  try {
    const result = await runWithDuckDbLock(params.engine.db, async () => {
      throwIfAborted(params.signal);
      await params.engine.db.registerOPFSFileName?.(pqUri);
      if (scUri) {
        await params.engine.db.registerOPFSFileName?.(scUri);
      }

      try {
        return await profileRelation({
          engine: params.engine,
          fromSql: `read_parquet(${sqlStringLiteral(pqUri)})`,
          ...(scUri ? { sidecarFromSql: `read_parquet(${sqlStringLiteral(scUri)})` } : {}),
          datasetId: params.dataset.id,
          datasetName: params.dataset.name,
          version: params.version,
          ...(params.source !== undefined ? { source: params.source } : {}),
          ...(params.config ? { config: params.config } : {}),
          ...(params.signal ? { signal: params.signal } : {}),
          ...(params.onProgress ? { onProgress: params.onProgress } : {}),
        });
      } finally {
        await params.engine.db.dropFile?.(pqUri).catch(() => undefined);
        if (scUri) {
          await params.engine.db.dropFile?.(scUri).catch(() => undefined);
        }
      }
    });

    // Guard one last time before committing so an abort right at the finish line never persists.
    throwIfAborted(params.signal);

    const audit: AuditRecord = {
      id: makeId('aud'),
      datasetId: params.dataset.id,
      at: result.report.createdAt,
      action: 'profile',
      versionFrom: params.version.id,
      versionTo: params.version.id,
      details:
        `Profiled v${params.version.seq} (${result.report.sampling.mode}, asOfDate ${result.report.asOfDate}): ` +
        `${result.report.summary.totalIssues} finding${result.report.summary.totalIssues === 1 ? '' : 's'} ` +
        `(${result.report.summary.issueCountsBySeverity.high} high, ${result.report.summary.issueCountsBySeverity.medium} medium, ` +
        `${result.report.summary.issueCountsBySeverity.low} low, ${result.report.summary.issueCountsBySeverity.info} info).`,
    };

    await saveCompletedProfileReport(params.metaDb, {
      report: result.report,
      evidence: result.evidence,
      audit,
      jobId,
    });

    return result;
  } catch (error) {
    const cancelled = error instanceof ProfileCancelledError || params.signal?.aborted === true;
    await params.metaDb.jobs
      .update(jobId, {
        status: cancelled ? 'cancelled' : 'failed',
        updatedAt: new Date().toISOString(),
        errorMessage: cancelled
          ? 'Quality profiling was cancelled by the user.'
          : error instanceof Error
            ? error.message
            : String(error),
      })
      .catch(() => undefined);
    throw error;
  }
}
