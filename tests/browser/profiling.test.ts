// Browser integration tests for M2 Dataset Quality Profiling:
// - Dexie v1 -> v2 schema migration preserving existing M1 records
// - Real OPFS Parquet + DuckDB-WASM profiling, persistence, EvidenceRecord, and AuditRecord
// - Historical profiling report preservation across reruns (explicit asOfDate)
// - Cancellation guarantees (cancelled run NEVER stored as completed report)
// - Dataset immutability (original SHA-256 and version dm-rowsha256-v1 unchanged)
// - deleteDatasetWithGc cascade cleanup of profiles & evidence
import Dexie from 'dexie';
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserPlatform } from '@/engine/duckdb/browser';
import { loadEngine } from '@/engine/duckdb/loader';
import { importFromSpec, verifyVersionIntegrity } from '@/engine/ingest/pipeline';
import { ProfileCancelledError, runAndSaveDatasetProfile } from '@/engine/profile/profiler';
import { deleteDatasetWithGc, listProfilesForVersion, loadLatestProfileForVersion } from '@/engine/storage/commit';
import { createDatabase, DEFAULT_PROJECT_ID, ensureDefaultProject } from '@/engine/storage/db';
import { clearDirectoryEntries, getOpfsRoot, tmpFileSegments } from '@/engine/storage/opfs';
import { createIngestWorkerSession } from '@/workers/ingest-client';

const createdDbs: string[] = [];

async function makeEnv(suffix: string) {
  const dbName = `dm-prof-${suffix}-${crypto.randomUUID().slice(0, 8)}`;
  createdDbs.push(dbName);
  const metaDb = createDatabase(dbName);
  const root = await getOpfsRoot();
  await clearDirectoryEntries(root, ['tmp']);
  await clearDirectoryEntries(root, ['p']);
  await ensureDefaultProject(metaDb);
  const engine = await loadEngine(createBrowserPlatform());
  const worker = createIngestWorkerSession();
  return { dbName, metaDb, root, engine, worker };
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

describe('M2 Quality Profiling in browser (Dexie v2 + OPFS + DuckDB-WASM)', () => {
  it('migrates an existing Dexie v1 workspace cleanly to v2 without losing M1 metadata', async () => {
    const dbName = `dm-mig-${crypto.randomUUID().slice(0, 8)}`;
    createdDbs.push(dbName);

    // Seed a v1-only Dexie database simulating an existing M1 browser profile
    const v1 = new Dexie(dbName);
    v1.version(1).stores({
      projects: 'id, createdAt',
      sources: 'id, projectId, sha256, uploadedAt',
      importSpecs: 'id, sourceId, createdAt',
      datasets: 'id, projectId, *lineage, isSample, updatedAt',
      versions: 'id, datasetId, [datasetId+seq], importSpecId, createdAt',
      steps: 'id, datasetId, versionId, createdAt',
      audit: 'id, datasetId, at, action',
      jobs: 'id, projectId, status, updatedAt',
    });
    await v1.open();
    await v1.table('projects').put({
      id: DEFAULT_PROJECT_ID,
      name: 'Default project',
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    await v1.table('datasets').put({
      id: 'ds_m1_existing',
      projectId: DEFAULT_PROJECT_ID,
      name: 'legacy_m1',
      headVersionId: 'v_m1_1',
      lineage: ['src_m1'],
      isSample: false,
      createdAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });
    v1.close();

    // Open with DataMindDB (v2)
    const v2 = createDatabase(dbName);
    await v2.open();
    expect(v2.verno).toBe(2);
    expect((await v2.datasets.get('ds_m1_existing'))?.name).toBe('legacy_m1');
    expect(await v2.profiles.count()).toBe(0);
    expect(await v2.evidence.count()).toBe(0);
    v2.close();
  });

  it('profiles OPFS Parquet immutably, preserves historical reports, blocks cancelled runs from saving, and cleans up on delete', async () => {
    const env = await makeEnv('lifecycle');
    try {
      const csv = [
        'order_id,region,amount,order_date',
        'ORD-01,North,100.00,2025-01-10',
        'ORD-02,north ,110.00,2025-01-11',
        'ORD-02,north ,110.00,2025-01-11',
        'ORD-03,NORTH,120.00,2030-05-01',
        'ORD-04,South,9999.00,2025-01-12',
        'ORD-05,,105.00,2025-01-13',
      ].join('\n');

      const blob = new Blob([csv], { type: 'text/csv' });
      const staged = await env.worker.stageAndDetect({
        file: blob,
        fileName: 'browser_quality.csv',
        sourceId: 'src_q1',
        specId: 'spec_q1',
        stageToOpfs: true,
        tmpOriginalSegments: tmpFileSegments('src_q1.orig'),
      });

      const imported = await importFromSpec({
        metaDb: env.metaDb,
        root: env.root,
        engine: {
          db: env.engine.db as never,
          conn: env.engine.conn as never,
          duckdbVersion: env.engine.duckdbVersion,
        },
        worker: env.worker,
        spec: staged.proposedSpec,
        tier: staged.report.tier,
        newSource: {
          id: staged.sourceId,
          fileName: 'browser_quality.csv',
          byteSize: blob.size,
          sha256: staged.sha256,
          detectedFormat: staged.report.detectedFormat,
          tmpOriginalSegments: staged.tmpOriginalSegments ?? [],
        },
        srcRefKind: staged.report.srcRefKind,
      });

      // 1. Cancelled profiling run must NEVER be persisted as a completed report
      const ac = new AbortController();
      await expect(
        runAndSaveDatasetProfile({
          metaDb: env.metaDb,
          engine: {
            db: env.engine.db as never,
            conn: env.engine.conn as never,
            duckdbVersion: env.engine.duckdbVersion,
          },
          dataset: imported.dataset,
          version: imported.version,
          ...(imported.source ? { source: imported.source } : {}),
          config: { asOfDate: '2026-12-29' },
          signal: ac.signal,
          onProgress: (ev) => {
            if (ev.stage === 'base_metrics') ac.abort();
          },
        }),
      ).rejects.toBeInstanceOf(ProfileCancelledError);
      expect(await env.metaDb.profiles.count()).toBe(0);
      expect(await env.metaDb.evidence.count()).toBe(0);
      const cancelledJobs = await env.metaDb.jobs.where('status').equals('cancelled').count();
      expect(cancelledJobs).toBe(1);

      // 2. First completed run (asOfDate = 2026-12-29)
      const firstRun = await runAndSaveDatasetProfile({
        metaDb: env.metaDb,
        engine: {
          db: env.engine.db as never,
          conn: env.engine.conn as never,
          duckdbVersion: env.engine.duckdbVersion,
        },
        dataset: imported.dataset,
        version: imported.version,
        ...(imported.source ? { source: imported.source } : {}),
        config: { asOfDate: '2026-12-29' },
      });
      expect(firstRun.report.summary.exactDuplicateRowCount).toBe(1);
      expect(firstRun.report.issues.some((i) => i.kind === 'implausible_or_future_dates')).toBe(true);

      // 3. Second completed run with different asOfDate preserves BOTH historical reports
      const secondRun = await runAndSaveDatasetProfile({
        metaDb: env.metaDb,
        engine: {
          db: env.engine.db as never,
          conn: env.engine.conn as never,
          duckdbVersion: env.engine.duckdbVersion,
        },
        dataset: imported.dataset,
        version: imported.version,
        ...(imported.source ? { source: imported.source } : {}),
        config: { asOfDate: '2031-01-01', keyChecks: [['region', 'order_date']] },
      });
      expect(secondRun.report.issues.some((i) => i.kind === 'implausible_or_future_dates')).toBe(false);

      const history = await listProfilesForVersion(env.metaDb, imported.dataset.id, imported.version.id);
      expect(history).toHaveLength(2);
      const latest = await loadLatestProfileForVersion(
        env.metaDb,
        imported.dataset.id,
        imported.version.id,
        imported.version.rowChecksum.sha256,
      );
      expect(latest?.id).toBe(secondRun.report.id);

      // 4. Dataset immutability (I1/I2): verify original file SHA-256 and version row checksum remain identical
      const integrity = await verifyVersionIntegrity({
        metaDb: env.metaDb,
        root: env.root,
        engine: {
          db: env.engine.db as never,
          conn: env.engine.conn as never,
          duckdbVersion: env.engine.duckdbVersion,
        },
        worker: env.worker,
        versionId: imported.version.id,
      });
      expect(integrity.verified).toBe(true);
      expect(integrity.sourceIntact).toBe(true);
      expect(integrity.actualChecksum).toBe(imported.version.rowChecksum.sha256);

      // 5. Cascade delete removes profiles and evidence cleanly alongside dataset & source
      const gc = await deleteDatasetWithGc(env.metaDb, env.root, imported.dataset.id);
      expect(gc.deletedSourceIds).toEqual([imported.source?.id]);
      expect(await env.metaDb.profiles.count()).toBe(0);
      expect(await env.metaDb.evidence.count()).toBe(0);
    } finally {
      env.worker.dispose();
      await env.engine.conn.close().catch(() => undefined);
      await env.engine.db.terminate().catch(() => undefined);
      env.metaDb.close();
    }
  });
});
