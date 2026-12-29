// Executes all committed fixture expectations (tests/fixtures/data/**/*.expect.json) plus
// generated boundary/hostile fixtures (if present on D:) through real detection, SQL compilation,
// DuckDB projection, sidecar capture, and deterministic 2-pass replay checksum verification.
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as xlsx from 'xlsx';
import type { FixtureExpectation } from '../../scripts/fixtures/generate';
import { buildExcelRawArrowIpc } from '../../src/engine/ingest/arrow-ipc';
import {
  buildCanonicalRowsSql,
  type ChecksumColumnDef,
  createStreamingRowChecksum,
} from '../../src/engine/ingest/checksum';
import { detectAndProposeImport } from '../../src/engine/ingest/detect';
import { normalizeMixedCsvLineEndingsBytes, transcodeFileToUtf8Stream } from '../../src/engine/ingest/encoding';
import { IngestError } from '../../src/engine/ingest/errors';
import { extractExcelRegion, summarizeExcelWorkbook, type XlsxApi } from '../../src/engine/ingest/excel';
import {
  buildCsvStageSql,
  compileImportProjectionSql,
  materializeImportSidecar,
} from '../../src/engine/ingest/sql-compiler';
import { classifyCsvSize } from '../../src/engine/limits';
import { createNodeDuckDb, type NodeDuckDbHandle } from '../helpers/duckdb-node';

const DATA_DIR = join(process.cwd(), 'tests', 'fixtures', 'data');
const GEN_DIR = join(process.cwd(), 'tests', 'fixtures', 'generated');

function findExpectFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...findExpectFiles(p));
    } else if (entry.isFile() && entry.name.endsWith('.expect.json')) {
      out.push(p);
    }
  }
  return out.sort();
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function readStreamToUint8Array(stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

const EXPECT_FILES = findExpectFiles(DATA_DIR);

describe('M1 Fixture Catalog (TESTING_STRATEGY §4)', () => {
  let duck: NodeDuckDbHandle;

  beforeAll(async () => {
    duck = await createNodeDuckDb(true);
  }, 30_000);

  afterAll(async () => {
    const handle = duck as NodeDuckDbHandle | undefined;
    if (handle) {
      const homeDir = handle.homeDir;
      await handle.close();
      expect(existsSync(homeDir)).toBe(false);
    }
  });

  async function cleanupFixtureDuckState(sliceTables: readonly string[] = []): Promise<void> {
    const dropSlices = sliceTables.map((t) => `DROP TABLE IF EXISTS ${t};`).join(' ');
    await duck.conn
      .query(
        `DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar; DROP TABLE IF EXISTS stg_rejects; DROP TABLE IF EXISTS stg_reject_scans; ${dropSlices}`,
      )
      .catch(() => undefined);
    await duck.db.dropFile?.('fix_stage.csv').catch(() => undefined);
  }

  async function runImportPass(
    fixturePath: string,
    specExpect: FixtureExpectation,
    fileBytes: Uint8Array<ArrayBuffer>,
    onSliceTables?: (tables: readonly string[]) => void,
  ) {
    const fileName = relative(DATA_DIR, fixturePath).split(/[\\/]/).pop() ?? specExpect.fixture;
    const blob = new Blob([fileBytes]);
    const loadXlsx = async () => xlsx as unknown as XlsxApi;

    const first = await detectAndProposeImport({
      sourceId: 'src_fix',
      specId: 'spec_fix',
      fileName,
      byteSize: fileBytes.byteLength,
      sha256: sha256Hex(fileBytes),
      blob,
      loadXlsx,
      overrides: {
        ...(specExpect.resolvedDecisions ? { decisions: specExpect.resolvedDecisions } : {}),
        ...(specExpect.overrides?.sheet ? { sheet: specExpect.overrides.sheet } : {}),
        ...(specExpect.overrides?.hasHeader !== undefined ? { hasHeader: specExpect.overrides.hasHeader } : {}),
        ...(specExpect.overrides?.mergedDataPolicy ? { mergedDataPolicy: specExpect.overrides.mergedDataPolicy } : {}),
      },
    });

    if (specExpect.expectedFormat) expect(first.report.detectedFormat).toBe(specExpect.expectedFormat);
    if (specExpect.expectedTier) expect(first.report.tier).toBe(specExpect.expectedTier);

    const spec = first.proposedSpec;
    const isExcel = spec.format === 'xlsx' || spec.format === 'xlsm' || spec.format === 'xls';
    const srcRefKind = first.report.srcRefKind;

    await cleanupFixtureDuckState();

    let extraWarnings: string[] = [];
    if (isExcel) {
      const wb = xlsx.read(fileBytes, {
        type: 'array',
        dense: true,
        cellNF: true,
        cellFormula: true,
        cellStyles: true,
        bookVBA: false,
        cellDates: false,
        ...(spec.sheet ? { sheets: [spec.sheet] } : {}),
      });
      const summary = summarizeExcelWorkbook(
        wb as unknown as Parameters<typeof summarizeExcelWorkbook>[0],
        xlsx as unknown as XlsxApi,
      );
      const targetSheet =
        spec.sheet ?? (summary.sheets.find((s) => !s.hidden && s.regions.length > 0) ?? summary.sheets[0])?.name;
      const region = spec.region ?? summary.sheets.find((s) => s.name === targetSheet)?.regions[0];
      if (!targetSheet || !region) {
        throw new IngestError({
          code: 'NO_DATA_FOUND',
          title: 'No worksheet region',
          explanation: 'No non-empty region found.',
          nextStep: 'Check sheet.',
        });
      }
      const extraction = extractExcelRegion(
        wb as unknown as Parameters<typeof extractExcelRegion>[0],
        xlsx as unknown as XlsxApi,
        targetSheet,
        region,
        {
          headerRows: spec.headerRows,
          mergedDataPolicy: spec.mergedDataPolicy,
          decisions: spec.decisions,
        },
      );
      extraWarnings = extraction.warnings.map((w) => w.code);
      const ipc = buildExcelRawArrowIpc(spec, extraction.stagingRows);
      await duck.conn.insertArrowFromIPCStream(ipc, { name: 'stg_raw', create: true });
    } else {
      if (!spec.dialect) throw new Error('Expected dialect');
      const hasUtf8Bom =
        fileBytes.length >= 3 && fileBytes[0] === 0xef && fileBytes[1] === 0xbb && fileBytes[2] === 0xbf;
      const encoding = spec.encoding ?? 'utf-8';
      let utf8Bytes =
        encoding === 'utf-8' && !hasUtf8Bom
          ? new Uint8Array(fileBytes)
          : await readStreamToUint8Array(await transcodeFileToUtf8Stream(blob, encoding));
      if (spec.dialect.lineEnding === 'mixed') {
        utf8Bytes = normalizeMixedCsvLineEndingsBytes(utf8Bytes, {
          delimiter: spec.dialect.delimiter,
          quote: spec.dialect.quote,
          escape: spec.dialect.escape,
        });
      }
      await duck.db.registerFileBuffer('fix_stage.csv', utf8Bytes);
      await duck.conn.query(buildCsvStageSql('fix_stage.csv', spec.dialect, spec.columns.length));
    }

    const hasRejects =
      Number(
        (await duck.conn.query("SELECT count(*)::BIGINT AS c FROM duckdb_tables() WHERE table_name = 'stg_rejects'"))
          .toArray()[0]
          ?.toJSON().c ?? 0,
      ) > 0;

    const compiled = compileImportProjectionSql(spec, isExcel ? 'excel-arrow' : 'csv', srcRefKind, hasRejects);
    onSliceTables?.(compiled.projectionSliceTables);

    for (const stmt of compiled.createProjectedStatements) {
      await duck.conn.query(stmt);
    }
    await materializeImportSidecar(duck.conn, compiled);

    // Assert I2 row-identity invariant on every fixture import pass
    const rawRowCount = Number(
      (await duck.conn.query('SELECT count(*)::BIGINT AS c FROM stg_raw')).toArray()[0]?.toJSON().c ?? 0,
    );
    const idCheck = (await duck.conn.query(compiled.rowIdCheckSql)).toArray()[0]?.toJSON();
    const rowCount = Number(idCheck?.total_rows ?? 0);
    expect(rowCount).toBe(rawRowCount);
    expect(Number(idCheck?.distinct_ids ?? 0)).toBe(rowCount);
    expect(Number(idCheck?.null_ids ?? 0)).toBe(0);
    if (rowCount > 0) {
      expect(Number(idCheck?.min_id ?? 0)).toBe(1);
      expect(Number(idCheck?.max_id ?? 0)).toBe(rowCount);
    }

    const rejectCount = Number(
      (await duck.conn.query("SELECT count(*)::BIGINT AS c FROM stg_sidecar WHERE column_name = '_row'"))
        .toArray()[0]
        ?.toJSON().c ?? 0,
    );
    const castFailureCount = Number(
      (await duck.conn.query("SELECT count(*)::BIGINT AS c FROM stg_sidecar WHERE column_name != '_row'"))
        .toArray()[0]
        ?.toJSON().c ?? 0,
    );

    const checksumCols: ChecksumColumnDef[] = compiled.finalColumns.map((c) => ({
      name: c.name,
      duckdbType: c.duckdbType,
    }));
    const canonicalSql = buildCanonicalRowsSql('stg_projected', checksumCols);
    const hasher = await createStreamingRowChecksum(checksumCols);
    const reader = await duck.conn.send(canonicalSql);
    for await (const batch of reader) {
      const vec = batch.getChildAt(0);
      if (!vec) continue;
      for (let i = 0; i < batch.numRows; i++) {
        hasher.appendRowLine(String(vec.get(i) ?? ''));
      }
    }
    const rowChecksum = hasher.digest();

    const warnings = new Set([...first.report.warnings.map((w) => w.code), ...extraWarnings]);

    return {
      warnings,
      rowCount,
      columnCount: spec.columns.length,
      rejectCount,
      castFailureCount,
      rowChecksum,
    };
  }

  for (const expectFile of EXPECT_FILES) {
    const expectSpec = JSON.parse(readFileSync(expectFile, 'utf8')) as FixtureExpectation;
    const fixturePath = expectFile.slice(0, -'.expect.json'.length);

    it(expectSpec.fixture, async () => {
      const bytes = new Uint8Array(readFileSync(fixturePath));
      const fileName = fixturePath.split(/[\\/]/).pop() ?? expectSpec.fixture;

      if (expectSpec.fixture === 'hostile/hostile_wide_5000_cols.csv') {
        const limitCheck = classifyCsvSize({
          bytes: bytes.byteLength,
          rows: 1,
          cells: 5000,
        });
        expect(limitCheck).toEqual({ accepted: true, tier: 'comfortable' });
      }

      if (expectSpec.outcome === 'error') {
        await expect(
          detectAndProposeImport({
            sourceId: 'src_err',
            specId: 'spec_err',
            fileName,
            byteSize: bytes.byteLength,
            sha256: sha256Hex(bytes),
            blob: new Blob([bytes]),
            loadXlsx: async () => xlsx as unknown as XlsxApi,
          }),
        ).rejects.toMatchObject({ code: expectSpec.expectedErrorCode });
        return;
      }

      if (expectSpec.expectedDecisions && expectSpec.expectedDecisions.length > 0) {
        const bare = await detectAndProposeImport({
          sourceId: 'src_bare',
          specId: 'spec_bare',
          fileName,
          byteSize: bytes.byteLength,
          sha256: sha256Hex(bytes),
          blob: new Blob([bytes]),
          loadXlsx: async () => xlsx as unknown as XlsxApi,
        });
        const actualIds = bare.report.needsDecision.map((d) => d.id);
        for (const reqDec of expectSpec.expectedDecisions) {
          expect(actualIds).toContain(reqDec);
        }
      }

      let activeSlices: readonly string[] = [];
      try {
        const pass1 = await runImportPass(fixturePath, expectSpec, bytes, (slices) => {
          activeSlices = slices;
        });
        if (expectSpec.expectedRowCount !== undefined) expect(pass1.rowCount).toBe(expectSpec.expectedRowCount);
        if (expectSpec.expectedColumnCount !== undefined) {
          expect(pass1.columnCount).toBe(expectSpec.expectedColumnCount);
        }
        if (expectSpec.expectedRejectCount !== undefined) {
          expect(pass1.rejectCount).toBe(expectSpec.expectedRejectCount);
        }
        if (expectSpec.expectedCastFailureCount !== undefined) {
          expect(pass1.castFailureCount).toBe(expectSpec.expectedCastFailureCount);
        }
        if (expectSpec.expectedWarnings) {
          for (const w of expectSpec.expectedWarnings) {
            expect(pass1.warnings.has(w)).toBe(true);
          }
        }
        if (expectSpec.sqlChecks) {
          for (const check of expectSpec.sqlChecks) {
            const row = (await duck.conn.query(check.sql)).toArray()[0]?.toJSON() ?? {};
            const normalizedRow: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(row)) {
              normalizedRow[k] = typeof v === 'bigint' ? Number(v) : v;
            }
            expect(normalizedRow).toEqual(check.expectedFirstRow);
          }
        }

        // Full 2-pass deterministic replay check on EVERY import_ok fixture (including 500- and 5,000-column fixtures)
        const pass2 = await runImportPass(fixturePath, expectSpec, bytes, (slices) => {
          activeSlices = slices;
        });
        expect(pass2.rowChecksum).toBe(pass1.rowChecksum);
      } finally {
        await cleanupFixtureDuckState(activeSlices);
      }

      const remainingTables = (await duck.conn.query('SELECT table_name FROM duckdb_tables()'))
        .toArray()
        .map((r) => String(r.toJSON().table_name ?? ''));
      expect(remainingTables).toEqual([]);
    }, 90_000);
  }

  describe.runIf(existsSync(join(GEN_DIR, 'csv_over_5m_rows.csv')))(
    'Generated limit & hostile boundary fixtures on D:',
    () => {
      it('rejects >5,000,000-row CSV pre-import via OVER_LIMIT', async () => {
        const p = join(GEN_DIR, 'csv_over_5m_rows.csv');
        const size = statSync(p).size;
        const headBuf = new Uint8Array(readFileSync(p).subarray(0, 2_000_000));
        await expect(
          detectAndProposeImport({
            sourceId: 'src_over_rows',
            specId: 'spec_over_rows',
            fileName: 'csv_over_5m_rows.csv',
            byteSize: size,
            sha256: '0'.repeat(64),
            blob: new Blob([headBuf]),
            loadXlsx: async () => xlsx as unknown as XlsxApi,
          }),
        ).rejects.toMatchObject({ code: 'OVER_LIMIT' });
      });

      it('detects and imports 10 MB single-cell CSV without choking', async () => {
        const p = join(GEN_DIR, 'hostile_long_cell_10mb.csv');
        const bytes = new Uint8Array(readFileSync(p));
        let slices: readonly string[] = [];
        try {
          const pass = await runImportPass(
            p,
            {
              fixture: 'generated/hostile_long_cell_10mb.csv',
              group: 'hostile',
              outcome: 'import_ok',
              expectedFormat: 'csv',
              expectedRowCount: 1,
              expectedColumnCount: 2,
              expectedRejectCount: 0,
              expectedCastFailureCount: 0,
            },
            bytes,
            (s) => {
              slices = s;
            },
          );
          expect(pass.rowCount).toBe(1);
          expect(pass.rowChecksum).toMatch(/^[0-9a-f]{64}$/);
        } finally {
          await cleanupFixtureDuckState(slices);
        }
      });
    },
  );
});
