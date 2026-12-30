// Versioned Zod schemas for Dataset Quality Profiling (FR-DQ-001..006, NFR-MNT-002).
// Framework-free: no React or DOM imports.
import { z } from 'zod';
import { ColumnTypeSchema, SemanticRoleSchema } from '../ingest/specs';

z.config({ jitless: true });

export const LARGE_PROFILE_ROW_THRESHOLD = 1_000_000;
export const DEFAULT_PROFILE_SAMPLE_ROWS = 100_000;
export const DEFAULT_PROFILE_BATCH_SIZE = 25;
export const MAX_PROFILE_BATCH_SIZE = 25;
export const DEFAULT_MAX_EXAMPLES = 5;

export const IsoDateOnlySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'asOfDate must be YYYY-MM-DD');

export const ProfileModeSchema = z.enum(['auto', 'exact', 'sampled']);
export type ProfileMode = z.infer<typeof ProfileModeSchema>;

export const ProfileConfigSchema = z.object({
  mode: ProfileModeSchema.default('auto'),
  sampleTargetRows: z.number().int().min(100).max(1_000_000).default(DEFAULT_PROFILE_SAMPLE_ROWS),
  asOfDate: IsoDateOnlySchema,
  keyChecks: z.array(z.array(z.string().min(1)).min(1)).default([]),
  batchSize: z.number().int().min(1).max(MAX_PROFILE_BATCH_SIZE).default(DEFAULT_PROFILE_BATCH_SIZE),
  maxExamplesPerIssue: z.number().int().min(1).max(20).default(DEFAULT_MAX_EXAMPLES),
  enableFuzzyCategorySuggestions: z.boolean().default(true),
});
export type ProfileConfig = z.infer<typeof ProfileConfigSchema>;

export const SamplingStrategySchema = z.enum(['full_scan', 'deterministic_rowid_stride']);
export type SamplingStrategy = z.infer<typeof SamplingStrategySchema>;

export const SamplingInfoSchema = z.object({
  mode: z.enum(['exact', 'sampled']),
  datasetRows: z.number().int().min(0),
  sampleSize: z.number().int().min(0),
  samplingFraction: z.number().min(0).max(1),
  strategy: SamplingStrategySchema,
  stride: z.number().int().min(1),
  exactLinearMetrics: z.boolean(),
  approximateDistinct: z.boolean(),
  description: z.string().min(1),
});
export type SamplingInfo = z.infer<typeof SamplingInfoSchema>;

export const HistogramBinSchema = z.object({
  lower: z.number(),
  upper: z.number(),
  lowerInclusive: z.boolean(),
  upperInclusive: z.boolean(),
  count: z.number().int().min(0),
  pct: z.number().min(0).max(100),
});
export type HistogramBin = z.infer<typeof HistogramBinSchema>;

export const TopValueEntrySchema = z.object({
  value: z.string(),
  count: z.number().int().min(0),
  pct: z.number().min(0).max(100),
});
export type TopValueEntry = z.infer<typeof TopValueEntrySchema>;

export const NumericOutlierSummarySchema = z.object({
  iqrLowerFence: z.number().nullable(),
  iqrUpperFence: z.number().nullable(),
  iqrCount: z.number().int().min(0),
  madThreshold: z.number(),
  madCount: z.number().int().min(0),
  evaluatedOnSample: z.boolean(),
  skippedReason: z.string().optional(),
});
export type NumericOutlierSummary = z.infer<typeof NumericOutlierSummarySchema>;

export const NumericProfileSchema = z.object({
  min: z.string().nullable(),
  max: z.string().nullable(),
  minNum: z.number().nullable(),
  maxNum: z.number().nullable(),
  mean: z.number().nullable(),
  stdDev: z.number().nullable(),
  p05: z.number().nullable(),
  p25: z.number().nullable(),
  median: z.number().nullable(),
  p75: z.number().nullable(),
  p95: z.number().nullable(),
  iqr: z.number().nullable(),
  mad: z.number().nullable(),
  quantilesAreSampled: z.boolean(),
  histogram: z.array(HistogramBinSchema),
  histogramBinningMethod: z.enum(['equal_width_fd', 'single_value', 'none']),
  outlierSummary: NumericOutlierSummarySchema.nullable(),
});
export type NumericProfile = z.infer<typeof NumericProfileSchema>;

export const TextProfileSchema = z.object({
  minLength: z.number().int().min(0).nullable(),
  maxLength: z.number().int().min(0).nullable(),
  avgLength: z.number().min(0).nullable(),
  leadingTrailingWhitespaceCount: z.number().int().min(0),
  whitespaceIsSampled: z.boolean(),
});
export type TextProfile = z.infer<typeof TextProfileSchema>;

export const TemporalProfileSchema = z.object({
  minDate: z.string().nullable(),
  maxDate: z.string().nullable(),
  spanDays: z.number().int().min(0).nullable(),
  futureDateCount: z.number().int().min(0),
  implausiblePastDateCount: z.number().int().min(0),
});
export type TemporalProfile = z.infer<typeof TemporalProfileSchema>;

export const IdentifierHintSchema = z.object({
  isLikelyIdentifier: z.boolean(),
  reasons: z.array(z.string()),
});
export type IdentifierHint = z.infer<typeof IdentifierHintSchema>;

export const ColumnProfileSchema = z.object({
  name: z.string().min(1),
  originalHeader: z.string(),
  type: ColumnTypeSchema,
  sqlType: z.string().min(1),
  role: SemanticRoleSchema,
  totalRows: z.number().int().min(0),
  nonNullCount: z.number().int().min(0),
  nullCount: z.number().int().min(0),
  nullPct: z.number().min(0).max(100),
  emptyStringCount: z.number().int().min(0).nullable(),
  whitespaceOnlyCount: z.number().int().min(0).nullable(),
  distinctCount: z.number().int().min(0),
  uniquenessPct: z.number().min(0).max(100).nullable(),
  distinctIsApproximate: z.boolean(),
  distinctMethod: z.enum(['exact', 'hll_approx']),
  castFailureCount: z.number().int().min(0),
  numeric: NumericProfileSchema.nullable(),
  text: TextProfileSchema.nullable(),
  temporal: TemporalProfileSchema.nullable(),
  topValues: z.array(TopValueEntrySchema),
  otherCount: z.number().int().min(0),
  topValuesAreSampled: z.boolean(),
  sampleExamples: z.array(z.string()),
  identifierHint: IdentifierHintSchema,
});
export type ColumnProfile = z.infer<typeof ColumnProfileSchema>;

export const QualityIssueKindSchema = z.enum([
  'missing_values',
  'empty_rows',
  'all_null_column',
  'constant_column',
  'exact_duplicate_rows',
  'identifier_duplicates',
  'user_key_duplicates',
  'leading_trailing_whitespace',
  'category_variants',
  'fuzzy_category_suggestion',
  'type_mismatch_or_invalid_number',
  'mixed_or_invalid_dates',
  'implausible_or_future_dates',
  'numeric_outliers',
  'likely_identifier',
]);
export type QualityIssueKind = z.infer<typeof QualityIssueKindSchema>;

export const QualityIssueCategorySchema = z.enum([
  'completeness',
  'uniqueness',
  'consistency',
  'validity',
  'distribution',
  'structure',
]);
export type QualityIssueCategory = z.infer<typeof QualityIssueCategorySchema>;

export const QualityIssueClassificationSchema = z.enum(['quality_issue', 'anomaly_indicator', 'advisory_hint']);
export type QualityIssueClassification = z.infer<typeof QualityIssueClassificationSchema>;

export const QualityIssueSeveritySchema = z.enum(['high', 'medium', 'low', 'info']);
export type QualityIssueSeverity = z.infer<typeof QualityIssueSeveritySchema>;

export const IssueExampleSchema = z.object({
  rowId: z.number().int().min(1).nullable(),
  srcRef: z.string().nullable(),
  value: z.string().nullable(),
  detail: z.string().min(1),
});
export type IssueExample = z.infer<typeof IssueExampleSchema>;

export const QualityIssueSchema = z.object({
  id: z.string().min(1),
  kind: QualityIssueKindSchema,
  category: QualityIssueCategorySchema,
  classification: QualityIssueClassificationSchema,
  severity: QualityIssueSeveritySchema,
  title: z.string().min(1),
  description: z.string().min(1),
  caveat: z.string().min(1),
  columns: z.array(z.string()),
  affectedRowCount: z.number().int().min(0),
  affectedRowPct: z.number().min(0).max(100),
  affectedColumnCount: z.number().int().min(0),
  isApproximate: z.boolean(),
  evaluationScope: z.enum(['full_dataset', 'deterministic_sample', 'sidecar']),
  sampleSize: z.number().int().min(0),
  method: z.object({
    name: z.string().min(1),
    params: z.record(z.string(), z.unknown()),
  }),
  examples: z.array(IssueExampleSchema),
});
export type QualityIssue = z.infer<typeof QualityIssueSchema>;

export const DatasetQualitySummarySchema = z.object({
  totalRows: z.number().int().min(0),
  totalColumns: z.number().int().min(0),
  totalCells: z.number().int().min(0),
  totalNullCells: z.number().int().min(0),
  completenessPct: z.number().min(0).max(100),
  columnsWithNulls: z.number().int().min(0),
  allNullColumns: z.number().int().min(0),
  emptyRowCount: z.number().int().min(0),
  exactDuplicateRowCount: z.number().int().min(0),
  exactDuplicateGroupCount: z.number().int().min(0),
  exactDuplicateInvolvedRows: z.number().int().min(0),
  exactDuplicateStatus: z.enum(['exact', 'skipped_memory_guard']),
  castFailureCount: z.number().int().min(0),
  rejectCount: z.number().int().min(0),
  issueCountsBySeverity: z.object({
    high: z.number().int().min(0),
    medium: z.number().int().min(0),
    low: z.number().int().min(0),
    info: z.number().int().min(0),
  }),
  totalIssues: z.number().int().min(0),
  affectedColumnCount: z.number().int().min(0),
});
export type DatasetQualitySummary = z.infer<typeof DatasetQualitySummarySchema>;

export const KeyCheckResultSchema = z.object({
  columns: z.array(z.string().min(1)).min(1),
  kind: z.enum(['auto_identifier', 'user_selected']),
  duplicateGroupCount: z.number().int().min(0),
  involvedRowCount: z.number().int().min(0),
  extraDuplicateRowCount: z.number().int().min(0),
  status: z.enum(['unique', 'duplicates_found', 'skipped_memory_guard']),
});
export type KeyCheckResult = z.infer<typeof KeyCheckResultSchema>;

export const ProfileReportSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  status: z.literal('completed'),
  datasetId: z.string().min(1),
  datasetName: z.string().min(1),
  versionId: z.string().min(1),
  versionSeq: z.number().int().min(1),
  rowChecksum: z.object({
    format: z.literal('dm-rowsha256-v1'),
    sha256: z.string().min(1),
  }),
  source: z
    .object({
      sourceId: z.string().min(1),
      fileName: z.string().min(1),
      sha256: z.string().min(1),
    })
    .nullable(),
  asOfDate: IsoDateOnlySchema,
  config: ProfileConfigSchema,
  sampling: SamplingInfoSchema,
  summary: DatasetQualitySummarySchema,
  columns: z.array(ColumnProfileSchema),
  issues: z.array(QualityIssueSchema),
  keyCheckResults: z.array(KeyCheckResultSchema).default([]),
  evidenceId: z.string().min(1),
  durationMs: z.number().min(0),
  createdAt: z.string().min(1),
  engine: z.object({
    app: z.string().min(1),
    duckdb: z.string().min(1),
  }),
});
export type ProfileReport = z.infer<typeof ProfileReportSchema>;

/** Pure migration entry point for future ProfileReport schema versions (NFR-MNT-002). */
export function migrateProfileReport(raw: unknown): ProfileReport {
  const parsed = ProfileReportSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`Unsupported or invalid ProfileReport: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
}

/** Formats a local Date into a deterministic YYYY-MM-DD calendar date string without UTC drift. */
export function formatLocalIsoDate(date = new Date()): string {
  const y = String(date.getFullYear()).padStart(4, '0');
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Computes deterministic stride sampling parameters for a dataset row count and mode.
 * When `mode === 'auto'`, datasets up to 1,000,000 rows use full exact scans; larger datasets
 * deterministically sample roughly `sampleTargetRows` rows using `((_dm_row_id - 1) % stride) = 0`.
 */
export function resolveSamplingPlan(params: {
  readonly datasetRows: number;
  readonly mode: ProfileMode;
  readonly sampleTargetRows: number;
}): SamplingInfo {
  const { datasetRows, mode, sampleTargetRows } = params;
  const shouldSample =
    datasetRows > 0 &&
    (mode === 'sampled'
      ? datasetRows > sampleTargetRows
      : mode === 'auto' && datasetRows > LARGE_PROFILE_ROW_THRESHOLD);

  if (!shouldSample) {
    return {
      mode: 'exact',
      datasetRows,
      sampleSize: datasetRows,
      samplingFraction: datasetRows > 0 ? 1 : 0,
      strategy: 'full_scan',
      stride: 1,
      exactLinearMetrics: true,
      approximateDistinct: false,
      description:
        datasetRows === 0
          ? 'Exact full scan (0 rows).'
          : `Exact full scan across all ${datasetRows.toLocaleString('en-US')} rows.`,
    };
  }

  const stride = Math.max(2, Math.floor(datasetRows / sampleTargetRows));
  const sampleSize = Math.ceil(datasetRows / stride);
  const samplingFraction = datasetRows > 0 ? Math.min(1, sampleSize / datasetRows) : 0;

  return {
    mode: 'sampled',
    datasetRows,
    sampleSize,
    samplingFraction,
    strategy: 'deterministic_rowid_stride',
    stride,
    exactLinearMetrics: true,
    approximateDistinct: true,
    description:
      `Exact linear counts and ranges across all ${datasetRows.toLocaleString('en-US')} rows; ` +
      `deterministic sample of ${sampleSize.toLocaleString('en-US')} rows (every ${stride}th row by _dm_row_id) ` +
      'for quantiles, histograms, outliers, and text pattern checks; approximate HyperLogLog distinct counts.',
  };
}
