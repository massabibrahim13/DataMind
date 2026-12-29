// Node DuckDB-WASM integration tests for Dataset Quality Profiling:
// - Python reference oracle parity (counts exact, floats <= 1e-9, linear quantiles, ddof=1, IQR/MAD)
// - Dedicated clean baseline fixture (0 issues)
// - Comprehensive fixture triggering every FR-DQ-002 & FR-DQ-006 detector
// - Explicit asOfDate reproducibility
// - Exact duplicate hash-collision safety (injected constant hash = 42)
// - Wide table column batching (> 25 columns)
// - Deterministic stride sampling reproducibility & approximate labels
// - AbortSignal cancellation & EvidenceRecord I6 invariant validation
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeDuckDb, type NodeDuckDbHandle } from '../../../tests/helpers/duckdb-node';
import { EvidenceRecordSchema } from '../evidence/schema';
import { buildCanonicalRowsSql, createStreamingRowChecksum, schemaToChecksumColumns } from '../ingest/checksum';
import { detectAndProposeImport } from '../ingest/detect';
import { buildCsvStageSql, compileImportProjectionSql, materializeImportSidecar } from '../ingest/sql-compiler';
import type { VersionColumnSchema, VersionRecord } from '../storage/db';
import { ProfileCancelledError, profileRelation } from './profiler';
import type { QualityIssueKind } from './specs';

const ROOT = process.cwd();
const DATA_DIR = join(ROOT, 'tests', 'fixtures', 'data');
const SAMPLES_DIR = join(ROOT, 'public', 'samples');
const ORACLE_PATH = join(ROOT, 'tests', 'oracle', 'expected', 'm2_profiles.json');

interface OracleFixture {
  readonly fixture: string;
  readonly asOfDate: string;
  readonly summary: {
    readonly totalRows: number;
    readonly totalColumns: number;
    readonly totalCells: number;
    readonly totalNullCells: number;
    readonly completenessPct: number;
    readonly emptyRowCount: number;
    readonly exactDuplicateRowCount: number;
    readonly exactDuplicateGroupCount: number;
    readonly exactDuplicateInvolvedRows: number;
  };
  readonly columns: Record<
    string,
    {
      readonly type: string;
      readonly role: string;
      readonly totalRows: number;
      readonly nonNullCount: number;
      readonly nullCount: number;
      readonly nullPct: number;
      readonly distinctCount: number;
      readonly castFailureCount: number;
      readonly numeric: {
        readonly min: string | null;
        readonly max: string | null;
        readonly sum: string | null;
        readonly mean: number | null;
        readonly stdDev: number | null;
        readonly p05: number | null;
        readonly p25: number | null;
        readonly median: number | null;
        readonly p75: number | null;
        readonly p95: number | null;
        readonly iqr: number | null;
        readonly mad: number | null;
        readonly iqrOutlierCount: number;
        readonly madOutlierCount: number;
      } | null;
      readonly text: {
        readonly minLength: number | null;
        readonly maxLength: number | null;
        readonly avgLength: number | null;
        readonly leadingTrailingWhitespaceCount: number;
      } | null;
      readonly temporal: {
        readonly minDate: string | null;
        readonly maxDate: string | null;
        readonly spanDays: number | null;
        readonly futureDateCount: number;
        readonly implausiblePastDateCount: number;
      } | null;
    }
  >;
}

function expectClose(actual: number | null, expected: number | null, label: string, relTol = 1e-9): void {
  if (expected === null) {
    expect(actual, label).toBeNull();
    return;
  }
  expect(actual, label).not.toBeNull();
  const absTol = Math.max(1e-12, Math.abs(expected) * relTol);
  expect(Math.abs((actual ?? 0) - expected), `${label}: actual=${actual} expected=${expected}`).toBeLessThanOrEqual(
    absTol,
  );
}

describe('Dataset Quality Profiler (DuckDB-WASM integration)', () => {
  let duck: NodeDuckDbHandle;

  beforeAll(async () => {
    duck = await createNodeDuckDb(true);
  }, 30_000);

  afterAll(async () => {
    if (duck) {
      const home = duck.homeDir;
      await duck.close();
      expect(existsSync(home)).toBe(false);
    }
  });

  async function stageCsvAsVersion(
    csvPath: string,
    tableName: string,
  ): Promise<{
    readonly version: VersionRecord;
    readonly hasSidecar: boolean;
    readonly sidecarTable: string;
    readonly sourceSha256: string;
  }> {
    const bytes = new Uint8Array(readFileSync(csvPath));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const fileName = csvPath.split(/[\\/]/).pop() ?? 'fixture.csv';
    const detected = await detectAndProposeImport({
      sourceId: `src_${tableName}`,
      specId: `spec_${tableName}`,
      fileName,
      byteSize: bytes.byteLength,
      sha256,
      blob: new Blob([bytes]),
      loadXlsx: async () => {
        throw new Error('Excel loader unused in CSV oracle test');
      },
    });
    const spec = detected.proposedSpec;
    expect(detected.report.needsDecision).toEqual([]);

    const regName = `${tableName}.csv`;
    const sidecarTable = `${tableName}_sidecar`;
    await duck.db.registerFileBuffer(regName, bytes);
    try {
      await duck.conn.query(
        `DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar; DROP TABLE IF EXISTS ${tableName}; DROP TABLE IF EXISTS ${sidecarTable};`,
      );
      if (!spec.dialect) throw new Error('Expected CSV dialect');
      await duck.conn.query(buildCsvStageSql(regName, spec.dialect, spec.columns.length));
      const compiled = compileImportProjectionSql(spec, 'csv', detected.report.srcRefKind, false);
      for (const stmt of compiled.createProjectedStatements) {
        await duck.conn.query(stmt);
      }
      await materializeImportSidecar(duck.conn, compiled);
      await duck.conn.query(`CREATE OR REPLACE TEMP TABLE ${tableName} AS SELECT * FROM stg_projected`);
      await duck.conn.query(`CREATE OR REPLACE TEMP TABLE ${sidecarTable} AS SELECT * FROM stg_sidecar`);

      const cntRes = await duck.conn.query(`SELECT CAST(COUNT(*) AS BIGINT) AS cnt FROM ${tableName}`);
      const rowCount = Number(cntRes.toArray()[0]?.toJSON().cnt ?? 0);

      const scCntRes = await duck.conn.query(`SELECT CAST(COUNT(*) AS BIGINT) AS cnt FROM ${sidecarTable}`);
      const sidecarCount = Number(scCntRes.toArray()[0]?.toJSON().cnt ?? 0);

      const failByColRes = await duck.conn.query(
        `SELECT column_name, CAST(COUNT(*) AS BIGINT) AS cnt FROM ${sidecarTable} GROUP BY column_name`,
      );
      const castFailuresByColumn: Record<string, number> = {};
      for (const r of failByColRes.toArray()) {
        const j = r.toJSON();
        castFailuresByColumn[String(j.column_name)] = Number(j.cnt);
      }

      const schema: VersionColumnSchema[] = [
        {
          name: '_dm_row_id',
          originalHeader: '_dm_row_id',
          type: 'integer',
          sqlType: 'BIGINT',
          role: 'identifier',
          defaultAggregation: 'none',
        },
        {
          name: '_dm_src_ref',
          originalHeader: '_dm_src_ref',
          type: 'text',
          sqlType: 'VARCHAR',
          role: 'text',
          defaultAggregation: 'none',
        },
        ...spec.columns.map((c) => ({
          name: c.name,
          originalHeader: c.originalHeader,
          type: c.type,
          sqlType:
            c.type === 'decimal'
              ? `DECIMAL(38, ${c.decimalScale ?? 2})`
              : c.type === 'integer'
                ? 'BIGINT'
                : c.type === 'boolean'
                  ? 'BOOLEAN'
                  : c.type === 'date'
                    ? 'DATE'
                    : c.type === 'datetime'
                      ? 'TIMESTAMP'
                      : 'VARCHAR',
          role: c.role,
          defaultAggregation: c.defaultAggregation,
        })),
      ];

      const csCols = schemaToChecksumColumns(schema);
      const hasher = await createStreamingRowChecksum(csCols);
      const stream = await duck.conn.send(buildCanonicalRowsSql(tableName, csCols));
      for await (const batch of stream) {
        const col = batch.getChildAt(0);
        if (!col) continue;
        for (let i = 0; i < batch.numRows; i++) {
          hasher.appendRowLine(String(col.get(i) ?? ''));
        }
      }
      const checksumHex = hasher.digest();

      const version: VersionRecord = {
        id: `v_${tableName}`,
        datasetId: `ds_${tableName}`,
        seq: 1,
        parentVersionId: null,
        importSpecId: spec.id,
        stepId: null,
        schema,
        rowCount,
        columnCount: spec.columns.length,
        rejectCount: 0,
        castFailureCount: sidecarCount,
        castFailuresByColumn,
        warnings: [],
        tier: 'comfortable',
        rowChecksum: { format: 'dm-rowsha256-v1', sha256: checksumHex },
        engine: { app: '0.0.0', duckdb: duck.duckdbVersion },
        materialized: true,
        opfsPath: `/p/default/ds/ds_${tableName}/v/v_${tableName}.parquet`,
        opfsByteSize: 0,
        createdAt: '2026-12-29T12:00:00.000Z',
      };

      return { version, hasSidecar: sidecarCount > 0, sidecarTable, sourceSha256: sha256 };
    } finally {
      await duck.db.dropFile(regName).catch(() => undefined);
    }
  }

  it('matches committed Python reference oracle profiles across all 5 oracle fixtures', async () => {
    expect(existsSync(ORACLE_PATH)).toBe(true);
    const oracle = JSON.parse(readFileSync(ORACLE_PATH, 'utf8')) as {
      readonly asOfDate: string;
      readonly fixtures: Record<string, OracleFixture>;
    };

    const fileMap: Record<string, string> = {
      'quality/quality_clean_baseline.csv': join(DATA_DIR, 'quality', 'quality_clean_baseline.csv'),
      'quality/quality_issues.csv': join(DATA_DIR, 'quality', 'quality_issues.csv'),
      'quality/quality_comprehensive.csv': join(DATA_DIR, 'quality', 'quality_comprehensive.csv'),
      'clean/retail_sales_clean.csv': join(DATA_DIR, 'clean', 'retail_sales_clean.csv'),
      'samples/retail_sales_synthetic.csv': join(SAMPLES_DIR, 'retail_sales_synthetic.csv'),
    };

    for (const [fixtureId, expected] of Object.entries(oracle.fixtures)) {
      const csvPath = fileMap[fixtureId];
      if (!csvPath) throw new Error(`Missing path for ${fixtureId}`);
      const tableName = `tbl_${fixtureId.replace(/[^a-z0-9]/gi, '_')}`;
      const { version, hasSidecar, sidecarTable } = await stageCsvAsVersion(csvPath, tableName);

      const { report, evidence } = await profileRelation({
        engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
        fromSql: tableName,
        ...(hasSidecar ? { sidecarFromSql: sidecarTable } : {}),
        datasetId: version.datasetId,
        datasetName: fixtureId,
        version,
        config: { asOfDate: oracle.asOfDate },
      });

      // Evidence I6 check
      expect(EvidenceRecordSchema.safeParse(evidence).success).toBe(true);
      expect(evidence.rowCounts.used).toBeLessThanOrEqual(evidence.rowCounts.afterFilters);
      expect(evidence.rowCounts.afterFilters).toBeLessThanOrEqual(evidence.rowCounts.datasetRows);

      // Summary exact parity
      expect(report.summary.totalRows, `${fixtureId} rows`).toBe(expected.summary.totalRows);
      expect(report.summary.totalColumns, `${fixtureId} cols`).toBe(expected.summary.totalColumns);
      expect(report.summary.totalNullCells, `${fixtureId} nulls`).toBe(expected.summary.totalNullCells);
      expectClose(report.summary.completenessPct, expected.summary.completenessPct, `${fixtureId} completeness`);
      expect(report.summary.emptyRowCount, `${fixtureId} empty rows`).toBe(expected.summary.emptyRowCount);
      expect(report.summary.exactDuplicateRowCount, `${fixtureId} exact dup extra`).toBe(
        expected.summary.exactDuplicateRowCount,
      );
      expect(report.summary.exactDuplicateGroupCount, `${fixtureId} exact dup groups`).toBe(
        expected.summary.exactDuplicateGroupCount,
      );
      expect(report.summary.exactDuplicateInvolvedRows, `${fixtureId} exact dup involved`).toBe(
        expected.summary.exactDuplicateInvolvedRows,
      );

      for (const [colName, expCol] of Object.entries(expected.columns)) {
        const actCol = report.columns.find((c) => c.name === colName);
        expect(actCol, `${fixtureId}.${colName}`).toBeDefined();
        if (!actCol) continue;
        expect(actCol.nonNullCount, `${fixtureId}.${colName} nonNull`).toBe(expCol.nonNullCount);
        expect(actCol.nullCount, `${fixtureId}.${colName} null`).toBe(expCol.nullCount);
        expect(actCol.distinctCount, `${fixtureId}.${colName} distinct`).toBe(expCol.distinctCount);
        expect(actCol.castFailureCount, `${fixtureId}.${colName} castFailures`).toBe(expCol.castFailureCount);

        if (expCol.numeric) {
          expect(actCol.numeric, `${fixtureId}.${colName} numeric`).not.toBeNull();
          const num = actCol.numeric;
          if (num) {
            if (expCol.numeric.min !== null) {
              expectClose(Number(num.min), Number(expCol.numeric.min), `${fixtureId}.${colName} min`);
              expectClose(Number(num.max), Number(expCol.numeric.max), `${fixtureId}.${colName} max`);
            }
            expectClose(num.mean, expCol.numeric.mean, `${fixtureId}.${colName} mean`);
            expectClose(num.stdDev, expCol.numeric.stdDev, `${fixtureId}.${colName} stdDev`);
            expectClose(num.p05, expCol.numeric.p05, `${fixtureId}.${colName} p05`);
            expectClose(num.p25, expCol.numeric.p25, `${fixtureId}.${colName} p25`);
            expectClose(num.median, expCol.numeric.median, `${fixtureId}.${colName} median`);
            expectClose(num.p75, expCol.numeric.p75, `${fixtureId}.${colName} p75`);
            expectClose(num.p95, expCol.numeric.p95, `${fixtureId}.${colName} p95`);
            expectClose(num.iqr, expCol.numeric.iqr, `${fixtureId}.${colName} iqr`);
            expectClose(num.mad, expCol.numeric.mad, `${fixtureId}.${colName} mad`);
            if (expCol.role !== 'identifier') {
              expect(num.outlierSummary?.iqrCount, `${fixtureId}.${colName} iqrOut`).toBe(
                expCol.numeric.iqrOutlierCount,
              );
              expect(num.outlierSummary?.madCount, `${fixtureId}.${colName} madOut`).toBe(
                expCol.numeric.madOutlierCount,
              );
            }
          }
        } else {
          expect(actCol.numeric).toBeNull();
        }

        if (expCol.text) {
          expect(actCol.text, `${fixtureId}.${colName} text`).not.toBeNull();
          const txt = actCol.text;
          if (txt) {
            expect(txt.minLength, `${fixtureId}.${colName} minLen`).toBe(expCol.text.minLength);
            expect(txt.maxLength, `${fixtureId}.${colName} maxLen`).toBe(expCol.text.maxLength);
            expectClose(txt.avgLength, expCol.text.avgLength, `${fixtureId}.${colName} avgLen`);
            expect(txt.leadingTrailingWhitespaceCount, `${fixtureId}.${colName} ws`).toBe(
              expCol.text.leadingTrailingWhitespaceCount,
            );
          }
        } else {
          expect(actCol.text).toBeNull();
        }

        if (expCol.temporal) {
          expect(actCol.temporal, `${fixtureId}.${colName} temporal`).not.toBeNull();
          const tmp = actCol.temporal;
          if (tmp) {
            expect(tmp.minDate, `${fixtureId}.${colName} minDate`).toBe(expCol.temporal.minDate);
            expect(tmp.maxDate, `${fixtureId}.${colName} maxDate`).toBe(expCol.temporal.maxDate);
            expect(tmp.spanDays, `${fixtureId}.${colName} spanDays`).toBe(expCol.temporal.spanDays);
            expect(tmp.futureDateCount, `${fixtureId}.${colName} future`).toBe(expCol.temporal.futureDateCount);
            expect(tmp.implausiblePastDateCount, `${fixtureId}.${colName} past`).toBe(
              expCol.temporal.implausiblePastDateCount,
            );
          }
        } else {
          expect(actCol.temporal).toBeNull();
        }
      }
    }
  }, 30_000);

  it('produces zero quality issues on the dedicated clean baseline fixture', async () => {
    const { version } = await stageCsvAsVersion(
      join(DATA_DIR, 'quality', 'quality_clean_baseline.csv'),
      'tbl_clean_zero',
    );
    const { report } = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_clean_zero',
      datasetId: version.datasetId,
      datasetName: 'quality_clean_baseline',
      version,
      config: { asOfDate: '2026-12-29' },
    });

    expect(report.issues).toEqual([]);
    expect(report.summary.totalIssues).toBe(0);
    expect(report.summary.completenessPct).toBe(100);
    expect(report.summary.exactDuplicateRowCount).toBe(0);
    expect(report.keyCheckResults.find((k) => k.columns[0] === 'record_id')?.status).toBe('unique');
  });

  it('triggers every FR-DQ-002 and FR-DQ-006 detector on the comprehensive fixture with evidence and obeys asOfDate', async () => {
    const { version, sidecarTable } = await stageCsvAsVersion(
      join(DATA_DIR, 'quality', 'quality_comprehensive.csv'),
      'tbl_comp',
    );

    const { report } = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_comp',
      sidecarFromSql: sidecarTable,
      datasetId: version.datasetId,
      datasetName: 'quality_comprehensive',
      version,
      config: {
        asOfDate: '2026-12-29',
        keyChecks: [['region', 'const_status']],
      },
    });

    const detectedKinds = new Set<QualityIssueKind>(report.issues.map((i) => i.kind));
    const requiredKinds: QualityIssueKind[] = [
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
    ];
    for (const kind of requiredKinds) {
      expect(detectedKinds.has(kind), `Expected detector kind "${kind}" to fire`).toBe(true);
    }

    // Outliers must be flagged as anomaly_indicator (never error)
    const outlierIssue = report.issues.find((i) => i.kind === 'numeric_outliers');
    expect(outlierIssue?.classification).toBe('anomaly_indicator');
    expect(outlierIssue?.severity).toBe('info');
    expect(outlierIssue?.examples.length).toBeGreaterThan(0);

    // Sidecar cast failure for amount must surface raw text 'BAD_NUM'
    const amountCastIssue = report.issues.find(
      (i) => i.kind === 'type_mismatch_or_invalid_number' && i.columns.includes('amount'),
    );
    expect(amountCastIssue?.examples.some((e) => e.value === 'BAD_NUM')).toBe(true);

    // Changing asOfDate deterministically updates future-date classification
    const { report: futureAsOf } = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_comp',
      sidecarFromSql: sidecarTable,
      datasetId: version.datasetId,
      datasetName: 'quality_comprehensive',
      version,
      config: { asOfDate: '2031-01-01' },
    });
    const dateCol2026 = report.columns.find((c) => c.name === 'order_date')?.temporal;
    const dateCol2031 = futureAsOf.columns.find((c) => c.name === 'order_date')?.temporal;
    expect(dateCol2026?.futureDateCount).toBe(1);
    expect(dateCol2031?.futureDateCount).toBe(0);
    expect(dateCol2031?.implausiblePastDateCount).toBe(1);
  });

  it('guarantees exact duplicate hash-collision safety when every row produces the same hash', async () => {
    await duck.conn.query(`
      CREATE OR REPLACE TEMP TABLE tbl_collision AS
      SELECT * FROM (VALUES
        (1::BIGINT, 'line 2', 'A', 10::BIGINT),
        (2::BIGINT, 'line 3', 'B', 20::BIGINT),
        (3::BIGINT, 'line 4', 'C', 30::BIGINT),
        (4::BIGINT, 'line 5', 'B', 20::BIGINT),
        (5::BIGINT, 'line 6', 'D', 40::BIGINT)
      ) AS t(_dm_row_id, _dm_src_ref, label, val)
    `);
    const schema: VersionColumnSchema[] = [
      {
        name: '_dm_row_id',
        originalHeader: '_dm_row_id',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'identifier',
        defaultAggregation: 'none',
      },
      {
        name: '_dm_src_ref',
        originalHeader: '_dm_src_ref',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'text',
        defaultAggregation: 'none',
      },
      {
        name: 'label',
        originalHeader: 'label',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'dimension',
        defaultAggregation: 'count_distinct',
      },
      {
        name: 'val',
        originalHeader: 'val',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'measure.additive',
        defaultAggregation: 'sum',
      },
    ];
    const version: VersionRecord = {
      id: 'v_coll',
      datasetId: 'ds_coll',
      seq: 1,
      parentVersionId: null,
      importSpecId: 'spec_coll',
      stepId: null,
      schema,
      rowCount: 5,
      columnCount: 2,
      rejectCount: 0,
      castFailureCount: 0,
      castFailuresByColumn: {},
      warnings: [],
      tier: 'comfortable',
      rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'c'.repeat(64) },
      engine: { app: '0.0.0', duckdb: duck.duckdbVersion },
      materialized: true,
      opfsPath: '/p/default/ds/ds_coll/v/v_coll.parquet',
      opfsByteSize: 0,
      createdAt: '2026-12-29T12:00:00.000Z',
    };

    // Force 100% hash collision across all 5 rows (`42::UBIGINT`)
    const { report } = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_collision',
      datasetId: version.datasetId,
      datasetName: 'collision_test',
      version,
      config: { asOfDate: '2026-12-29' },
      duplicateHashExprOverride: '42::UBIGINT',
    });

    // Only rows 2 and 4 ('B', 20) are genuine duplicates despite every row colliding on hash 42!
    expect(report.summary.exactDuplicateGroupCount).toBe(1);
    expect(report.summary.exactDuplicateInvolvedRows).toBe(2);
    expect(report.summary.exactDuplicateRowCount).toBe(1);
  });

  it('produces identical deterministic sampled metrics across repeated runs while keeping linear stats exact', async () => {
    await duck.conn.query(`
      CREATE OR REPLACE TEMP TABLE tbl_sampled AS
      SELECT
        i::BIGINT AS _dm_row_id,
        'line ' || CAST(i + 1 AS VARCHAR) AS _dm_src_ref,
        CASE WHEN i % 100 = 0 THEN NULL ELSE CAST(i % 50 AS BIGINT) END AS grp_val,
        CASE WHEN i % 4 = 0 THEN 'Alpha' WHEN i % 4 = 1 THEN 'Beta' WHEN i % 4 = 2 THEN 'Gamma' ELSE 'Delta' END AS cat
      FROM range(1, 2001) AS t(i)
    `);
    const schema: VersionColumnSchema[] = [
      {
        name: '_dm_row_id',
        originalHeader: '_dm_row_id',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'identifier',
        defaultAggregation: 'none',
      },
      {
        name: '_dm_src_ref',
        originalHeader: '_dm_src_ref',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'text',
        defaultAggregation: 'none',
      },
      {
        name: 'grp_val',
        originalHeader: 'grp_val',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'measure.additive',
        defaultAggregation: 'sum',
      },
      {
        name: 'cat',
        originalHeader: 'cat',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'dimension',
        defaultAggregation: 'count_distinct',
      },
    ];
    const version: VersionRecord = {
      id: 'v_samp',
      datasetId: 'ds_samp',
      seq: 1,
      parentVersionId: null,
      importSpecId: 'spec_samp',
      stepId: null,
      schema,
      rowCount: 2000,
      columnCount: 2,
      rejectCount: 0,
      castFailureCount: 0,
      castFailuresByColumn: {},
      warnings: [],
      tier: 'large',
      rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'd'.repeat(64) },
      engine: { app: '0.0.0', duckdb: duck.duckdbVersion },
      materialized: true,
      opfsPath: '/p/default/ds/ds_samp/v/v_samp.parquet',
      opfsByteSize: 0,
      createdAt: '2026-12-29T12:00:00.000Z',
    };

    const run1 = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_sampled',
      datasetId: version.datasetId,
      datasetName: 'sampled_test',
      version,
      config: { mode: 'sampled', sampleTargetRows: 200, asOfDate: '2026-12-29' },
      reportId: 'prof_same',
      evidenceId: 'ev_same',
      now: '2026-12-29T12:00:00.000Z',
    });
    const run2 = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_sampled',
      datasetId: version.datasetId,
      datasetName: 'sampled_test',
      version,
      config: { mode: 'sampled', sampleTargetRows: 200, asOfDate: '2026-12-29' },
      reportId: 'prof_same',
      evidenceId: 'ev_same',
      now: '2026-12-29T12:00:00.000Z',
    });

    // Exact linear null count across all 2000 rows (20 multiples of 100)
    const numCol = run1.report.columns.find((c) => c.name === 'grp_val');
    expect(numCol).toBeDefined();
    expect(numCol?.nullCount).toBe(20);
    expect(numCol?.distinctIsApproximate).toBe(true);
    expect(numCol?.distinctMethod).toBe('hll_approx');
    expect(numCol?.numeric?.quantilesAreSampled).toBe(true);
    expect(run1.report.sampling.mode).toBe('sampled');
    expect(run1.report.sampling.sampleSize).toBe(200);
    expect(run1.report.sampling.stride).toBe(10);

    // Determinism across repeated runs (excluding wall-clock durationMs)
    expect({ ...run1.report, durationMs: 0 }).toEqual({ ...run2.report, durationMs: 0 });
  });

  it('profiles wide datasets (> 25 columns) cleanly in column batches and respects AbortSignal cancellation', async () => {
    const colExprs = Array.from({ length: 60 }, (_, idx) => `CAST((i + ${idx}) % 17 AS BIGINT) AS c_${idx}`).join(', ');
    await duck.conn.query(`
      CREATE OR REPLACE TEMP TABLE tbl_wide60 AS
      SELECT i::BIGINT AS _dm_row_id, 'line ' || CAST(i + 1 AS VARCHAR) AS _dm_src_ref, ${colExprs}
      FROM range(1, 51) AS t(i)
    `);
    const schema: VersionColumnSchema[] = [
      {
        name: '_dm_row_id',
        originalHeader: '_dm_row_id',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'identifier',
        defaultAggregation: 'none',
      },
      {
        name: '_dm_src_ref',
        originalHeader: '_dm_src_ref',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'text',
        defaultAggregation: 'none',
      },
      ...Array.from({ length: 60 }, (_, idx) => ({
        name: `c_${idx}`,
        originalHeader: `c_${idx}`,
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'measure.additive',
        defaultAggregation: 'sum',
      })),
    ];
    const version: VersionRecord = {
      id: 'v_w60',
      datasetId: 'ds_w60',
      seq: 1,
      parentVersionId: null,
      importSpecId: 'spec_w60',
      stepId: null,
      schema,
      rowCount: 50,
      columnCount: 60,
      rejectCount: 0,
      castFailureCount: 0,
      castFailuresByColumn: {},
      warnings: [],
      tier: 'comfortable',
      rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'e'.repeat(64) },
      engine: { app: '0.0.0', duckdb: duck.duckdbVersion },
      materialized: true,
      opfsPath: '/p/default/ds/ds_w60/v/v_w60.parquet',
      opfsByteSize: 0,
      createdAt: '2026-12-29T12:00:00.000Z',
    };

    const { report } = await profileRelation({
      engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
      fromSql: 'tbl_wide60',
      datasetId: version.datasetId,
      datasetName: 'wide_60',
      version,
      config: { asOfDate: '2026-12-29', batchSize: 25 },
    });
    expect(report.columns).toHaveLength(60);

    // Mid-run cancellation via AbortController
    const ac = new AbortController();
    await expect(
      profileRelation({
        engine: { db: duck.db as never, conn: duck.conn as never, duckdbVersion: duck.duckdbVersion },
        fromSql: 'tbl_wide60',
        datasetId: version.datasetId,
        datasetName: 'wide_60',
        version,
        config: { asOfDate: '2026-12-29', batchSize: 25 },
        signal: ac.signal,
        onProgress: (ev) => {
          if (ev.stage === 'base_metrics') ac.abort();
        },
      }),
    ).rejects.toBeInstanceOf(ProfileCancelledError);
  });
});
