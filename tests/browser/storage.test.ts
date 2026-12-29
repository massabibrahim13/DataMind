// Browser integration tests for M1 Step 1 foundations (OPFS, Dexie, commit protocol, recovery,
// single-writer Web Locks, reference-counted source deletion, and U9 move-after-DuckDB measurement).
import { afterEach, describe, expect, it } from 'vitest';
import { createBrowserPlatform } from '@/engine/duckdb/browser';
import { loadEngine } from '@/engine/duckdb/loader';
import { commitImport, deleteDatasetWithGc, recoverOnStartup } from '@/engine/storage/commit';
import { createDatabase, DEFAULT_PROJECT_ID, ensureDefaultProject } from '@/engine/storage/db';
import { WriterLockController } from '@/engine/storage/lock';
import {
  clearDirectoryEntries,
  getOpfsRoot,
  moveOrCopyOpfsFile,
  sourceOriginalSegments,
  tmpFileSegments,
  toDuckDbOpfsUri,
  versionParquetSegments,
  writeBytesToOpfs,
} from '@/engine/storage/opfs';
import { measureProjectUsage } from '@/engine/storage/quota';

const createdDbs: string[] = [];

async function makeTestEnv(suffix: string) {
  const dbName = `dm-test-${suffix}-${crypto.randomUUID().slice(0, 8)}`;
  createdDbs.push(dbName);
  const db = createDatabase(dbName);
  const root = await getOpfsRoot();
  await clearDirectoryEntries(root, ['tmp']);
  await clearDirectoryEntries(root, ['p']);
  return { db, root };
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

describe('Storage foundations in browser', () => {
  it('initializes default project, sweeps /tmp and marks stale jobs as interrupted on startup', async () => {
    const { db, root } = await makeTestEnv('startup');
    await writeBytesToOpfs(root, tmpFileSegments('orphan.bin'), new Uint8Array([1, 2, 3]));
    await db.jobs.put({
      id: 'job_stale',
      projectId: DEFAULT_PROJECT_ID,
      kind: 'import',
      status: 'running',
      tmpPaths: ['/tmp/orphan.bin'],
      startedAt: '2026-12-22T00:00:00.000Z',
      updatedAt: '2026-12-22T00:00:00.000Z',
    });

    const res = await recoverOnStartup(db, root, '2026-12-22T00:05:00.000Z');
    expect(res.tmpEntriesSwept).toBeGreaterThanOrEqual(1);
    expect(res.interruptedJobIds).toEqual(['job_stale']);
    expect((await db.projects.get(DEFAULT_PROJECT_ID))?.name).toBe('Default project');
    expect((await db.jobs.get('job_stale'))?.status).toBe('interrupted');
    await db.close();
  });

  it('commits atomically and cleans up moved files on fault injection between OPFS write and DB commit', async () => {
    const { db, root } = await makeTestEnv('fault');
    await ensureDefaultProject(db);
    const tmpOrig = tmpFileSegments('orig.csv');
    const tmpPq = tmpFileSegments('v1.parquet');
    await writeBytesToOpfs(root, tmpOrig, new TextEncoder().encode('a,b\n1,2\n'));
    await writeBytesToOpfs(root, tmpPq, new Uint8Array([80, 65, 82, 49]));

    await expect(
      commitImport(db, root, {
        projectId: DEFAULT_PROJECT_ID,
        newSource: {
          source: {
            id: 'src_fault',
            projectId: DEFAULT_PROJECT_ID,
            fileName: 'fault.csv',
            byteSize: 8,
            sha256: 'a'.repeat(64),
            detectedFormat: 'csv',
            uploadedAt: '2026-12-22T00:00:00.000Z',
          },
          tmpOriginalSegments: tmpOrig,
        },
        importSpec: {
          id: 'spec_fault',
          sourceId: 'src_fault',
          specVersion: 1,
          createdAt: '2026-12-22T00:00:00.000Z',
          spec: {
            specVersion: 1,
            id: 'spec_fault',
            sourceId: 'src_fault',
            datasetName: 'fault',
            format: 'csv',
            headerRows: [0],
            columns: [
              {
                sourceIndex: 0,
                originalHeader: 'a',
                name: 'a',
                type: 'integer',
                parse: {
                  locale: 'en-US',
                  decimalSeparator: '.',
                  thousandsSeparator: ',',
                  negativeParentheses: false,
                  isPercent: false,
                  nullTokens: [''],
                },
                role: 'measure.additive',
                defaultAggregation: 'sum',
              },
            ],
            nullTokens: [''],
            applyNullTokens: true,
            mergedDataPolicy: 'keep-top-left',
            decisions: {},
            largeFileConfirmed: false,
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        },
        dataset: {
          id: 'ds_fault',
          projectId: DEFAULT_PROJECT_ID,
          name: 'fault',
          headVersionId: 'ver_fault',
          lineage: ['src_fault'],
          isSample: false,
          createdAt: '2026-12-22T00:00:00.000Z',
          updatedAt: '2026-12-22T00:00:00.000Z',
        },
        version: {
          id: 'ver_fault',
          datasetId: 'ds_fault',
          seq: 1,
          parentVersionId: null,
          importSpecId: 'spec_fault',
          stepId: null,
          schema: [],
          rowCount: 1,
          columnCount: 1,
          rejectCount: 0,
          castFailureCount: 0,
          castFailuresByColumn: {},
          warnings: [],
          tier: 'comfortable',
          rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'b'.repeat(64) },
          engine: { app: '0.0.0', duckdb: 'v1.4.3' },
          materialized: true,
          createdAt: '2026-12-22T00:00:00.000Z',
        },
        tmpParquetSegments: tmpPq,
        audit: {
          id: 'aud_fault',
          datasetId: 'ds_fault',
          at: '2026-12-22T00:00:00.000Z',
          action: 'import',
          versionFrom: null,
          versionTo: 'ver_fault',
          details: 'Imported fault.csv',
        },
        beforeDbCommit() {
          throw new Error('simulated crash before commit');
        },
      }),
    ).rejects.toThrow(/simulated crash/);

    expect(await db.datasets.count()).toBe(0);
    expect(await db.sources.count()).toBe(0);
    const usage = await measureProjectUsage(db, DEFAULT_PROJECT_ID);
    expect(usage.totalBytes).toBe(0);
    await db.close();
  });

  it('retains a shared workbook Source when deleting one sheet dataset and removes it when the last dataset is deleted (Condition 5)', async () => {
    const { db, root } = await makeTestEnv('gc');
    const makeSpec = (id: string, name: string) => ({
      specVersion: 1 as const,
      id,
      sourceId: 'src_wb',
      datasetName: name,
      format: 'xlsx' as const,
      headerRows: [0],
      columns: [
        {
          sourceIndex: 0,
          originalHeader: 'id',
          name: 'id',
          type: 'integer' as const,
          parse: {
            locale: 'en-US',
            decimalSeparator: '.' as const,
            thousandsSeparator: ',' as const,
            negativeParentheses: false,
            isPercent: false,
            nullTokens: [''],
          },
          role: 'identifier' as const,
          defaultAggregation: 'none' as const,
        },
      ],
      nullTokens: [''],
      applyNullTokens: true,
      mergedDataPolicy: 'keep-top-left' as const,
      decisions: {},
      largeFileConfirmed: false,
      createdAt: '2026-12-22T00:00:00.000Z',
    });

    await writeBytesToOpfs(root, tmpFileSegments('wb.xlsx'), new Uint8Array([80, 75, 3, 4, 1, 2]));
    await writeBytesToOpfs(root, tmpFileSegments('s1.parquet'), new Uint8Array([80, 65, 82, 49, 1]));
    await commitImport(db, root, {
      projectId: DEFAULT_PROJECT_ID,
      newSource: {
        source: {
          id: 'src_wb',
          projectId: DEFAULT_PROJECT_ID,
          fileName: 'workbook.xlsx',
          byteSize: 6,
          sha256: 'c'.repeat(64),
          detectedFormat: 'xlsx',
          uploadedAt: '2026-12-22T00:00:00.000Z',
        },
        tmpOriginalSegments: tmpFileSegments('wb.xlsx'),
      },
      importSpec: {
        id: 'spec_s1',
        sourceId: 'src_wb',
        specVersion: 1,
        createdAt: '2026-12-22T00:00:00.000Z',
        spec: makeSpec('spec_s1', 'Sheet1'),
      },
      dataset: {
        id: 'ds_s1',
        projectId: DEFAULT_PROJECT_ID,
        name: 'Sheet1',
        headVersionId: 'ver_s1',
        lineage: ['src_wb'],
        isSample: false,
        createdAt: '2026-12-22T00:00:00.000Z',
        updatedAt: '2026-12-22T00:00:00.000Z',
      },
      version: {
        id: 'ver_s1',
        datasetId: 'ds_s1',
        seq: 1,
        parentVersionId: null,
        importSpecId: 'spec_s1',
        stepId: null,
        schema: [],
        rowCount: 1,
        columnCount: 1,
        rejectCount: 0,
        castFailureCount: 0,
        castFailuresByColumn: {},
        warnings: [],
        tier: 'comfortable',
        rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'd'.repeat(64) },
        engine: { app: '0.0.0', duckdb: 'v1.4.3' },
        materialized: true,
        createdAt: '2026-12-22T00:00:00.000Z',
      },
      tmpParquetSegments: tmpFileSegments('s1.parquet'),
      audit: {
        id: 'aud_s1',
        datasetId: 'ds_s1',
        at: '2026-12-22T00:00:00.000Z',
        action: 'import',
        versionFrom: null,
        versionTo: 'ver_s1',
        details: 'Sheet1',
      },
    });

    await writeBytesToOpfs(root, tmpFileSegments('s2.parquet'), new Uint8Array([80, 65, 82, 49, 2]));
    await commitImport(db, root, {
      projectId: DEFAULT_PROJECT_ID,
      existingSourceId: 'src_wb',
      importSpec: {
        id: 'spec_s2',
        sourceId: 'src_wb',
        specVersion: 1,
        createdAt: '2026-12-22T00:00:01.000Z',
        spec: makeSpec('spec_s2', 'Sheet2'),
      },
      dataset: {
        id: 'ds_s2',
        projectId: DEFAULT_PROJECT_ID,
        name: 'Sheet2',
        headVersionId: 'ver_s2',
        lineage: ['src_wb'],
        isSample: false,
        createdAt: '2026-12-22T00:00:01.000Z',
        updatedAt: '2026-12-22T00:00:01.000Z',
      },
      version: {
        id: 'ver_s2',
        datasetId: 'ds_s2',
        seq: 1,
        parentVersionId: null,
        importSpecId: 'spec_s2',
        stepId: null,
        schema: [],
        rowCount: 1,
        columnCount: 1,
        rejectCount: 0,
        castFailureCount: 0,
        castFailuresByColumn: {},
        warnings: [],
        tier: 'comfortable',
        rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'e'.repeat(64) },
        engine: { app: '0.0.0', duckdb: 'v1.4.3' },
        materialized: true,
        createdAt: '2026-12-22T00:00:01.000Z',
      },
      tmpParquetSegments: tmpFileSegments('s2.parquet'),
      audit: {
        id: 'aud_s2',
        datasetId: 'ds_s2',
        at: '2026-12-22T00:00:01.000Z',
        action: 'import',
        versionFrom: null,
        versionTo: 'ver_s2',
        details: 'Sheet2',
      },
    });

    const del1 = await deleteDatasetWithGc(db, root, 'ds_s1');
    expect(del1.retainedSourceIds).toEqual(['src_wb']);
    expect(del1.deletedSourceIds).toEqual([]);
    expect(await db.sources.get('src_wb')).toBeDefined();
    // Original workbook still readable in OPFS.
    const srcDir = sourceOriginalSegments(DEFAULT_PROJECT_ID, 'src_wb');
    let dir = root;
    for (const s of srcDir.slice(0, -1)) dir = await dir.getDirectoryHandle(s);
    const origFh = await dir.getFileHandle('original');
    expect((await origFh.getFile()).size).toBe(6);

    const del2 = await deleteDatasetWithGc(db, root, 'ds_s2');
    expect(del2.deletedSourceIds).toEqual(['src_wb']);
    expect(await db.sources.get('src_wb')).toBeUndefined();
    await db.close();
  });

  it('acquires single-writer Web Lock cleanly and detects contention', async () => {
    const c1 = new WriterLockController({ tabId: 'tab-1' });
    const c2 = new WriterLockController({ tabId: 'tab-2' });
    expect(await c1.acquire()).toBe('active');
    expect(await c2.acquire()).toBe('held-elsewhere');
    c1.dispose();
    c2.dispose();
  });

  it('U9: moves an OPFS Parquet file written by DuckDB after dropFile and queries it from final path', async () => {
    const { db: metaDb, root } = await makeTestEnv('u9');
    await ensureDefaultProject(metaDb);
    const engine = await loadEngine(createBrowserPlatform());

    try {
      const tmpSegs = tmpFileSegments('u9-stage.parquet');
      const tmpUri = toDuckDbOpfsUri(tmpSegs);
      const finalSegs = versionParquetSegments(DEFAULT_PROJECT_ID, 'ds_u9', 'ver_u9');
      const finalUri = toDuckDbOpfsUri(finalSegs);

      // Ensure parent /tmp directory exists before DuckDB writes to opfs://tmp/...
      await root.getDirectoryHandle('tmp', { create: true });
      await engine.db.registerOPFSFileName(tmpUri);
      await engine.conn.query(
        `COPY (SELECT 1 AS id, 'ok' AS status) TO '${tmpUri}' (FORMAT parquet, COMPRESSION zstd)`,
      );
      await engine.db.dropFile(tmpUri);

      const moveResult = await moveOrCopyOpfsFile(root, tmpSegs, finalSegs);
      expect(['move', 'copy-delete']).toContain(moveResult.method);
      expect(moveResult.byteSize).toBeGreaterThan(0);

      await engine.db.registerOPFSFileName(finalUri);
      const res = await engine.conn.query(`SELECT id, status FROM read_parquet('${finalUri}')`);
      const rows = res.toArray().map((r) => r.toJSON());
      expect(rows).toEqual([{ id: 1, status: 'ok' }]);
      await engine.db.dropFile(finalUri);
      console.log(`[measure] U9 commit move method=${moveResult.method}, parquetBytes=${moveResult.byteSize}`);
    } finally {
      await engine.conn.close().catch(() => undefined);
      await engine.db.terminate().catch(() => undefined);
      await metaDb.close();
    }
  });
});
