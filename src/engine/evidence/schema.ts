// Versioned EvidenceRecord schema (DATA_INTEGRITY §9, NFR-MNT-002).
// Framework-free: no React or DOM imports.
import { z } from 'zod';

z.config({ jitless: true });

export const EvidenceKindSchema = z.enum([
  'profile',
  'aggregate',
  'comparison',
  'contribution',
  'trend',
  'distribution',
  'correlation',
  'outliers',
  'quality',
  'model',
  'forecast',
  'scenario',
]);
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;

export const EvidenceDatasetRefSchema = z.object({
  datasetId: z.string().min(1),
  versionId: z.string().min(1),
  versionSeq: z.number().int().min(1),
  rowChecksum: z.string().min(1),
  sourceFileName: z.string(),
  sourceSha256: z.string(),
});
export type EvidenceDatasetRef = z.infer<typeof EvidenceDatasetRefSchema>;

export const EvidenceRowCountsSchema = z
  .object({
    datasetRows: z.number().int().min(0),
    afterFilters: z.number().int().min(0),
    used: z.number().int().min(0),
    excludedNulls: z.record(z.string(), z.number().int().min(0)),
  })
  .refine((rc) => rc.used <= rc.afterFilters && rc.afterFilters <= rc.datasetRows, {
    message: 'Row counts must satisfy used <= afterFilters <= datasetRows',
  });
export type EvidenceRowCounts = z.infer<typeof EvidenceRowCountsSchema>;

export const EvidenceMethodSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  params: z.record(z.string(), z.unknown()),
  library: z.string().optional(),
});
export type EvidenceMethod = z.infer<typeof EvidenceMethodSchema>;

export const EvidenceRecordSchema = z.object({
  id: z.string().min(1),
  schemaVersion: z.literal(1),
  kind: EvidenceKindSchema,
  dataset: EvidenceDatasetRefSchema,
  spec: z.unknown(),
  sql: z.string().optional(),
  columns: z.array(z.string()),
  filters: z.array(z.unknown()),
  assumptions: z.array(z.string()),
  method: EvidenceMethodSchema,
  rowCounts: EvidenceRowCountsSchema,
  result: z.object({
    shape: z.enum(['scalar', 'table', 'series']),
    data: z.unknown(),
    truncated: z.boolean(),
  }),
  diagnostics: z.object({
    warnings: z.array(z.string()),
    sampleSizeOk: z.boolean(),
    pValue: z.number().optional(),
    ci: z.tuple([z.number(), z.number()]).optional(),
  }),
  createdAt: z.string().min(1),
  engine: z.object({
    app: z.string().min(1),
    duckdb: z.string().min(1),
  }),
});
export type EvidenceRecord = z.infer<typeof EvidenceRecordSchema>;

/** Pure migration entry point for future EvidenceRecord schema versions (NFR-MNT-002). */
export function migrateEvidenceRecord(raw: unknown): EvidenceRecord {
  const parsed = EvidenceRecordSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  throw new Error(`Unsupported or invalid EvidenceRecord: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
}
