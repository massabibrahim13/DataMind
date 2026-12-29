// Browser integration tests for M1 Step 3: full CSV/Excel import pipeline -> OPFS Parquet + Dexie,
// cast-failure sidecars, replay reproducibility (I3), verify integrity, and Condition 5 multi-sheet GC.
import { afterEach, describe, expect, it } from 'vitest';
import * as xlsxRaw from 'xlsx';
import { createBrowserPlatform } from '@/engine/duckdb/browser';
import { loadEngine } from '@/engine/duckdb/loader';
import { importFromSpec, replayImportSpec, verifyVersionIntegrity } from '@/engine/ingest/pipeline';
import { loadDatasetBundle, queryDatasetPage, querySidecarPage } from '@/engine/ingest/query';
import { deleteDatasetWithGc } from '@/engine/storage/commit';
import { createDatabase, DEFAULT_PROJECT_ID, ensureDefaultProject } from '@/engine/storage/db';
import {
  clearDirectoryEntries,
  getOpfsRoot,
  sourceOriginalSegments,
  tmpFileSegments,
  writeBytesToOpfs,
} from '@/engine/storage/opfs';
import { createIngestWorkerSession } from '@/workers/ingest-client';

const xlsx = xlsxRaw as unknown as {
  utils: {
    aoa_to_sheet(data: unknown[][]): Record<string, unknown>;
    book_new(): Record<string, unknown>;
    book_append_sheet(wb: unknown, ws: unknown, name: string): void;
  };
  write(wb: unknown, opts: Record<string, unknown>): Uint8Array;
};

const createdDbs: string[] = [];

async function makeEnv(suffix: string) {
  const dbName = `dm-pipe-${suffix}-${crypto.randomUUID().slice(0, 8)}`;
  createdDbs.push(dbName);
  const metaDb = createDatabase(dbName);
  const root = await getOpfsRoot();
  await clearDirectoryEntries(root, ['tmp']);
  await clearDirectoryEntries(root, ['p']);
  await ensureDefaultProject(metaDb);
  const engine = await loadEngine(createBrowserPlatform());
  const worker = createIngestWorkerSession();
  return { metaDb, root, engine, worker };
}

afterEach(async () => {
  while (createdDbs.length > 0) {
    const name = createdDbs.pop();
    if (name) {
      const db = createDatabase(name);
      await db.delete().catch(() => undefined);
    }
  }
});

describe('Full M1 ingestion pipeline in browser (OPFS + DuckDB + Dexie)', () => {
  it('imports CSV with Windows-1252 + rejects + cast failures, queries Parquet & sidecar, replays identical checksum (I3), and verifies integrity', async () => {
    const env = await makeEnv('csv');
    try {
      // Windows-1252: 0x80 = Euro sign; 7/8 numeric rows triggers automatic decimal inference + 1 cast failure
      const csvTextLines = [
        'id;item;price;dt',
        '1;Widget;\x8012,50;25/03/2024',
        '2;Broken;bad_num;31/02/2024',
        '3;TooFewCols',
        '4;Alpha;\x808,00;26/03/2024',
        '5;Beta;\x809,25;27/03/2024',
        '6;Gamma;\x8010,10;28/03/2024',
        '7;Delta;\x8011,75;29/03/2024',
        '8;Epsilon;\x8014,00;30/03/2024',
        '9;Zeta;\x8015,50;31/03/2024',
      ];
      // Encode as true Windows-1252 byte stream (turning \x80 string char directly into byte 0x80)
      const bytes = Uint8Array.from(csvTextLines.join('\n'), (ch) => ch.charCodeAt(0) & 0xff);
      const tmpOrig = tmpFileSegments('win1252.csv');

      const detected = await env.worker.stageAndDetect({
        file: new Blob([bytes]),
        fileName: 'sales_eu.csv',
        sourceId: 'src_eu_csv',
        specId: 'spec_eu_csv',
        tmpOriginalSegments: tmpOrig,
      });
      expect(detected.report.encoding).toBe('windows-1252');
      expect(detected.proposedSpec.columns[2]?.type).toBe('decimal');

      const result = await importFromSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        spec: { ...detected.proposedSpec, largeFileConfirmed: true },
        tier: detected.report.tier,
        newSource: {
          id: 'src_eu_csv',
          fileName: 'sales_eu.csv',
          byteSize: bytes.byteLength,
          sha256: detected.sha256,
          detectedFormat: detected.report.detectedFormat,
          tmpOriginalSegments: tmpOrig,
        },
        reportWarnings: detected.report.warnings,
      });

      expect(result.version.rowCount).toBe(8);
      expect(result.version.rejectCount).toBe(1);
      expect(result.version.castFailureCount).toBe(2);
      expect(result.version.castFailuresByColumn).toEqual({ price: 1, dt: 1 });
      expect(result.version.rowChecksum.format).toBe('dm-rowsha256-v1');
      expect(result.version.sidecarPath).toBeTruthy();

      // Paged read back from Parquet
      const page = await queryDatasetPage({
        engine: env.engine,
        datasetId: result.dataset.id,
        version: result.version,
        offset: 0,
        limit: 10,
      });
      expect(page.totalRows).toBe(8);
      expect(page.rows[0]?.price).toBe('12.50');
      expect(page.rows[1]?.price).toBeNull();
      expect(page.rows[2]?.dt).toBe('2024-03-26');
      expect(page.rows[7]?.dt).toBe('2024-03-31');

      // Read failure sidecar
      const sidecar = await querySidecarPage({
        engine: env.engine,
        datasetId: result.dataset.id,
        version: result.version,
        offset: 0,
        limit: 20,
      });
      expect(sidecar).toHaveLength(3);
      expect(sidecar.map((s) => s.column_name)).toContain('_row');

      // Replay (I3): must produce identical checksum from stored original Source
      const replay = await replayImportSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        expectedVersionId: result.version.id,
      });
      expect(replay.matched).toBe(true);
      expect(replay.sourceSha256Matched).toBe(true);
      expect(replay.replayChecksum).toBe(result.version.rowChecksum.sha256);

      // Verify stored integrity
      const verifyOk = await verifyVersionIntegrity({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        versionId: result.version.id,
      });
      expect(verifyOk.verified).toBe(true);
      expect(verifyOk.sourceIntact).toBe(true);
      expect(verifyOk.parquetChecksumMatched).toBe(true);

      // Tamper source file in OPFS -> integrity check catches source modification!
      await writeBytesToOpfs(
        env.root,
        sourceOriginalSegments(DEFAULT_PROJECT_ID, 'src_eu_csv'),
        new TextEncoder().encode('tampered'),
      );
      const verifyTampered = await verifyVersionIntegrity({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        versionId: result.version.id,
      });
      expect(verifyTampered.verified).toBe(false);
      expect(verifyTampered.sourceIntact).toBe(false);
    } finally {
      env.worker.dispose();
      await env.engine.conn.close().catch(() => undefined);
      await env.engine.db.terminate().catch(() => undefined);
      await env.metaDb.close();
    }
  });

  it('imports two sheets from one XLSX workbook sharing one Source and preserves reference counting (Condition 5)', async () => {
    const env = await makeEnv('xlsx-multisheet');
    try {
      const wb = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(
        wb,
        xlsx.utils.aoa_to_sheet([
          ['id', 'total'],
          [1, 100.5],
          [2, 200.25],
        ]),
        'Orders',
      );
      xlsx.utils.book_append_sheet(
        wb,
        xlsx.utils.aoa_to_sheet([
          ['currency', 'rate'],
          ['EUR', 1.08],
        ]),
        'Rates',
      );
      const bytes = new Uint8Array(xlsx.write(wb, { type: 'array', bookType: 'xlsx' }));
      const tmpOrig = tmpFileSegments('multi.xlsx');

      const det1 = await env.worker.stageAndDetect({
        file: new Blob([bytes]),
        fileName: 'finance.xlsx',
        sourceId: 'src_wb_shared',
        specId: 'spec_orders',
        tmpOriginalSegments: tmpOrig,
        overrides: { sheet: 'Orders' },
      });

      const res1 = await importFromSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        spec: det1.proposedSpec,
        tier: det1.report.tier,
        newSource: {
          id: 'src_wb_shared',
          fileName: 'finance.xlsx',
          byteSize: bytes.byteLength,
          sha256: det1.sha256,
          detectedFormat: det1.report.detectedFormat,
          tmpOriginalSegments: tmpOrig,
        },
      });

      // Re-detect 2nd sheet from the already-committed Source OPFS path!
      const det2 = await env.worker.redetect({
        sourceId: 'src_wb_shared',
        specId: 'spec_rates',
        opfsSegments: sourceOriginalSegments(DEFAULT_PROJECT_ID, 'src_wb_shared'),
        fileName: 'finance.xlsx',
        sha256: det1.sha256,
        overrides: { sheet: 'Rates' },
      });

      const res2 = await importFromSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        spec: det2.proposedSpec,
        tier: det2.report.tier,
        existingSourceId: 'src_wb_shared',
      });

      const bundle1 = await loadDatasetBundle(env.metaDb, res1.dataset.id);
      expect(bundle1?.relatedDatasets.map((d) => d.id)).toEqual([res2.dataset.id]);

      // Deleting ds1 retains shared workbook source
      const gc1 = await deleteDatasetWithGc(env.metaDb, env.root, res1.dataset.id);
      expect(gc1.retainedSourceIds).toEqual(['src_wb_shared']);

      // ds2 still replays cleanly from retained Source!
      const replay2 = await replayImportSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        expectedVersionId: res2.version.id,
      });
      expect(replay2.matched).toBe(true);

      // Deleting last referencing dataset cleans up Source
      const gc2 = await deleteDatasetWithGc(env.metaDb, env.root, res2.dataset.id);
      expect(gc2.deletedSourceIds).toEqual(['src_wb_shared']);
    } finally {
      env.worker.dispose();
      await env.engine.conn.close().catch(() => undefined);
      await env.engine.db.terminate().catch(() => undefined);
      await env.metaDb.close();
    }
  });

  it('normalizes mixed CRLF/CR/LF CSV staging in worker while preserving untouched OPFS original SHA-256 and capturing extra-column rejects', async () => {
    const env = await makeEnv('csv-mixed-eol-ragged');
    try {
      // 6/7 valid rows have integer `qty` (>= 85% threshold) so `qty` auto-infers as `integer` and captures 1 cast failure
      const rawCsv =
        'id,comment,qty\r\n' +
        '1,"quoted\r\nline",10\n' +
        '2,TOO_SHORT\r\n' +
        '3,bad_int_row,not_a_num\r' +
        '4,too_wide,40,EXTRA_COL\n' +
        '5,clean,50\r\n' +
        '6,clean2,60\n' +
        '7,clean3,70\r\n' +
        '8,clean4,80\r' +
        '9,clean5,90\n';
      const bytes = new TextEncoder().encode(rawCsv);
      const tmpOrig = tmpFileSegments('mixed_ragged.csv');

      const detected = await env.worker.stageAndDetect({
        file: new Blob([bytes]),
        fileName: 'mixed_ragged.csv',
        sourceId: 'src_mixed_csv',
        specId: 'spec_mixed_csv',
        tmpOriginalSegments: tmpOrig,
      });

      expect(detected.report.warnings.map((w) => w.code)).toContain('MIXED_LINE_ENDINGS');

      const result = await importFromSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        spec: detected.proposedSpec,
        tier: detected.report.tier,
        newSource: {
          id: 'src_mixed_csv',
          fileName: 'mixed_ragged.csv',
          byteSize: bytes.byteLength,
          sha256: detected.sha256,
          detectedFormat: detected.report.detectedFormat,
          tmpOriginalSegments: tmpOrig,
        },
        reportWarnings: detected.report.warnings,
      });

      expect(result.version.rowCount).toBe(7);
      expect(result.version.rejectCount).toBe(2);
      expect(result.version.castFailureCount).toBe(1);

      const page = await queryDatasetPage({
        engine: env.engine,
        datasetId: result.dataset.id,
        version: result.version,
        offset: 0,
        limit: 10,
      });
      expect(page.rows[0]?.comment).toBe('quoted\r\nline');

      const sidecar = await querySidecarPage({
        engine: env.engine,
        datasetId: result.dataset.id,
        version: result.version,
        offset: 0,
        limit: 10,
      });
      expect(sidecar).toHaveLength(3);

      // Verify original file in OPFS still matches byte-for-byte upload SHA-256 and replays identically
      const verify = await verifyVersionIntegrity({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        versionId: result.version.id,
      });
      expect(verify.verified).toBe(true);
      expect(verify.sourceIntact).toBe(true);

      const replay = await replayImportSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: { db: env.engine.db, conn: env.engine.conn, duckdbVersion: env.engine.duckdbVersion },
        worker: env.worker,
        expectedVersionId: result.version.id,
      });
      expect(replay.matched).toBe(true);
    } finally {
      env.worker.dispose();
      await env.engine.conn.close().catch(() => undefined);
      await env.engine.db.terminate().catch(() => undefined);
      await env.metaDb.close();
    }
  });
});
