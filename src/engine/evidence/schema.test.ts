import { describe, expect, it } from 'vitest';
import { EvidenceRecordSchema, migrateEvidenceRecord } from './schema';

describe('EvidenceRecord schema (DATA_INTEGRITY §9)', () => {
  const validEvidence = {
    id: 'ev_01test',
    schemaVersion: 1 as const,
    kind: 'quality' as const,
    dataset: {
      datasetId: 'ds_1',
      versionId: 'v_1',
      versionSeq: 1,
      rowChecksum: 'a'.repeat(64),
      sourceFileName: 'sample.csv',
      sourceSha256: 'b'.repeat(64),
    },
    spec: { mode: 'auto', asOfDate: '2026-12-29' },
    columns: ['order_id', 'revenue'],
    filters: [],
    assumptions: ['Future dates evaluated strictly after 2026-12-29'],
    method: {
      name: 'datamind_dataset_quality_profile',
      version: '1.0.0',
      params: { samplingMode: 'exact', asOfDate: '2026-12-29' },
      library: 'duckdb-wasm@1.32.0',
    },
    rowCounts: {
      datasetRows: 100,
      afterFilters: 100,
      used: 100,
      excludedNulls: { revenue: 3 },
    },
    result: {
      shape: 'table' as const,
      data: { totalIssues: 2 },
      truncated: false,
    },
    diagnostics: {
      warnings: [],
      sampleSizeOk: true,
    },
    createdAt: '2026-12-29T12:00:00.000Z',
    engine: {
      app: '0.0.0',
      duckdb: '1.4.3',
    },
  };

  it('accepts a schema-valid evidence record and migrates cleanly', () => {
    const parsed = migrateEvidenceRecord(validEvidence);
    expect(parsed.id).toBe('ev_01test');
    expect(parsed.rowCounts.used).toBe(100);
  });

  it('rejects inconsistent row counts violating used <= afterFilters <= datasetRows (I6)', () => {
    const badUsed = {
      ...validEvidence,
      rowCounts: { ...validEvidence.rowCounts, used: 101 },
    };
    expect(EvidenceRecordSchema.safeParse(badUsed).success).toBe(false);

    const badAfterFilters = {
      ...validEvidence,
      rowCounts: { ...validEvidence.rowCounts, afterFilters: 120, used: 100 },
    };
    expect(EvidenceRecordSchema.safeParse(badAfterFilters).success).toBe(false);
  });
});
