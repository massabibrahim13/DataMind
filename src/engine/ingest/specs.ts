// Versioned Zod schemas for DetectionReport and ImportSpec (FR-ING-001..018, DATA_INTEGRITY §2-4, NFR-MNT-002).
import { z } from 'zod';

// Disable Zod v4 JIT `new Function(...)` compilation probe so strict CSP `script-src 'self' 'wasm-unsafe-eval'`
// never logs eval violations in main thread or ingest workers.
z.config({ jitless: true });

export const FileFormatSchema = z.enum(['csv', 'tsv', 'txt', 'xlsx', 'xlsm', 'xls']);
export type FileFormat = z.infer<typeof FileFormatSchema>;

export const SizeTierSchema = z.enum(['comfortable', 'large']);
export type SizeTier = z.infer<typeof SizeTierSchema>;

export const ConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type Confidence = z.infer<typeof ConfidenceSchema>;

export const ColumnTypeSchema = z.enum(['boolean', 'integer', 'decimal', 'date', 'datetime', 'text']);
export type ColumnType = z.infer<typeof ColumnTypeSchema>;

export const SemanticRoleSchema = z.enum([
  'identifier',
  'measure.additive',
  'measure.non_additive',
  'measure.ratio',
  'dimension',
  'time',
  'geography',
  'boolean',
  'text',
]);
export type SemanticRole = z.infer<typeof SemanticRoleSchema>;

export const AggregationSchema = z.enum(['sum', 'avg', 'min', 'max', 'count', 'count_distinct', 'none']);
export type Aggregation = z.infer<typeof AggregationSchema>;

export const TextEncodingSchema = z.enum(['utf-8', 'utf-16le', 'utf-16be', 'windows-1252', 'iso-8859-1']);
export type TextEncoding = z.infer<typeof TextEncodingSchema>;

export const BomKindSchema = z.enum(['none', 'utf-8', 'utf-16le', 'utf-16be']);
export type BomKind = z.infer<typeof BomKindSchema>;

export const CsvDialectSchema = z.object({
  delimiter: z.string().min(1),
  delimiterConfidence: ConfidenceSchema,
  quote: z.string().max(1),
  escape: z.string().max(1),
  hasHeader: z.boolean(),
  headerConfidence: ConfidenceSchema,
  headerRowIndex: z.number().int().min(0),
  leadingSkipRows: z.number().int().min(0),
  lineEnding: z.enum(['lf', 'crlf', 'cr', 'mixed']),
  duckdbConsistent: z.boolean().optional(),
});
export type CsvDialect = z.infer<typeof CsvDialectSchema>;

export const SheetRegionSchema = z.object({
  id: z.string().min(1),
  ref: z.string().min(1),
  startRow: z.number().int().min(0),
  endRow: z.number().int().min(0),
  startCol: z.number().int().min(0),
  endCol: z.number().int().min(0),
  headerRows: z.array(z.number().int().min(0)).min(1),
  estimatedDataRows: z.number().int().min(0),
  confidence: ConfidenceSchema,
});
export type SheetRegion = z.infer<typeof SheetRegionSchema>;

export const SheetSummarySchema = z.object({
  name: z.string(),
  index: z.number().int().min(0),
  hidden: z.boolean(),
  rowCountEstimate: z.number().int().min(0),
  colCountEstimate: z.number().int().min(0),
  ref: z.string().optional(),
  hasMergedDataCells: z.boolean().default(false),
  hasHiddenRows: z.boolean().default(false),
  hasHiddenCols: z.boolean().default(false),
  hasFormulasWithoutCache: z.boolean().default(false),
  regions: z.array(SheetRegionSchema),
});
export type SheetSummary = z.infer<typeof SheetSummarySchema>;

export const DecisionKindSchema = z.enum([
  'date_order',
  'number_locale',
  'delimiter',
  'encoding',
  'header_row',
  'merged_data_cells',
  'sheet_selection',
]);
export type DecisionKind = z.infer<typeof DecisionKindSchema>;

export const DecisionOptionSchema = z.object({
  value: z.string(),
  label: z.string(),
  description: z.string().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const NeedsDecisionSchema = z.object({
  id: z.string().min(1),
  kind: DecisionKindSchema,
  column: z.string().optional(),
  sheet: z.string().optional(),
  prompt: z.string().min(1),
  options: z.array(DecisionOptionSchema).min(2),
  blocking: z.literal(true),
});
export type NeedsDecision = z.infer<typeof NeedsDecisionSchema>;

export const ImportWarningSchema = z.object({
  code: z.string().min(1),
  severity: z.enum(['info', 'warning']),
  message: z.string().min(1),
  column: z.string().optional(),
  sheet: z.string().optional(),
});
export type ImportWarning = z.infer<typeof ImportWarningSchema>;

export const ColumnParseSchema = z.object({
  locale: z.string().default('en-US'),
  decimalSeparator: z.enum(['.', ',']).default('.'),
  thousandsSeparator: z.enum([',', '.', ' ', '']).default(','),
  dateFormat: z.string().optional(),
  negativeParentheses: z.boolean().default(false),
  currencySymbol: z.string().optional(),
  isPercent: z.boolean().default(false),
  nullTokens: z.array(z.string()).default(['', 'NA', 'N/A', 'null', '-']),
});
export type ColumnParse = z.infer<typeof ColumnParseSchema>;

export const ImportColumnSpecSchema = z.object({
  sourceIndex: z.number().int().min(0),
  originalHeader: z.string(),
  name: z.string().min(1),
  type: ColumnTypeSchema,
  decimalScale: z.number().int().min(0).max(18).optional(),
  parse: ColumnParseSchema,
  role: SemanticRoleSchema,
  defaultAggregation: AggregationSchema,
  unit: z.string().optional(),
  format: z.string().optional(),
});
export type ImportColumnSpec = z.infer<typeof ImportColumnSpecSchema>;

export const DetectionReportSchema = z.object({
  specVersion: z.literal(1),
  sourceId: z.string().min(1),
  fileName: z.string().min(1),
  byteSize: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  detectedFormat: FileFormatSchema,
  extensionFormat: z.string().optional(),
  extensionMismatch: z.boolean(),
  tier: SizeTierSchema,
  encoding: TextEncodingSchema.optional(),
  encodingConfidence: ConfidenceSchema.optional(),
  bom: BomKindSchema.optional(),
  dialect: CsvDialectSchema.optional(),
  sheets: z.array(SheetSummarySchema).optional(),
  selectedSheet: z.string().optional(),
  selectedRegionId: z.string().optional(),
  date1904: z.boolean().optional(),
  hasMacros: z.boolean().optional(),
  hasFormulasWithoutCache: z.boolean().optional(),
  needsDecision: z.array(NeedsDecisionSchema),
  warnings: z.array(ImportWarningSchema),
  proposedColumns: z.array(ImportColumnSpecSchema),
  previewRows: z.array(z.array(z.string().nullable())),
  estimatedRowCount: z.number().int().min(0),
  estimatedColumnCount: z.number().int().min(0),
  srcRefKind: z.enum(['line', 'record', 'cell']),
});
export type DetectionReport = z.infer<typeof DetectionReportSchema>;

export const ImportSpecSchema = z.object({
  specVersion: z.literal(1),
  id: z.string().min(1),
  sourceId: z.string().min(1),
  datasetName: z.string().min(1),
  format: FileFormatSchema,
  encoding: TextEncodingSchema.optional(),
  dialect: CsvDialectSchema.optional(),
  sheet: z.string().optional(),
  region: SheetRegionSchema.optional(),
  date1904: z.boolean().optional(),
  headerRows: z.array(z.number().int().min(0)),
  columns: z.array(ImportColumnSpecSchema).min(1),
  nullTokens: z.array(z.string()),
  applyNullTokens: z.boolean().default(true),
  mergedDataPolicy: z.enum(['keep-top-left', 'repeat']).default('keep-top-left'),
  decisions: z.record(z.string(), z.string()),
  largeFileConfirmed: z.boolean().default(false),
  createdAt: z.string(),
});
export type ImportSpec = z.infer<typeof ImportSpecSchema>;

/** Pure migration entry point for future ImportSpec schema versions (NFR-MNT-002). */
export function migrateImportSpec(raw: unknown): ImportSpec {
  const parsed = ImportSpecSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`Unsupported or invalid ImportSpec: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
}
