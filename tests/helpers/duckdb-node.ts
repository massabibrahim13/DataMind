// Node DuckDB-WASM test harness validating U8 (self-hosted parquet extension loads in Node)
// and providing a real DuckDB engine instance for unit and property tests.
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import * as duckdb from '@duckdb/duckdb-wasm';
import { DUCKDB_VERSION } from '@/engine/duckdb/config';
import { ENGINE_OPEN_CONFIG } from '@/engine/duckdb/loader';

const require = createRequire(import.meta.url);

export interface NodeDuckDbHandle {
  readonly db: duckdb.AsyncDuckDB;
  readonly conn: duckdb.AsyncDuckDBConnection;
  readonly duckdbVersion: string;
  close(): Promise<void>;
}

function createNodeWebWorkerShim(duckdbNodeCjsPath: string, workerModPath: string, homeDir: string): globalThis.Worker {
  const workerEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^(home|userprofile|homedrive|homepath)$/i.test(k)) {
      workerEnv[k] = v;
    }
  }
  workerEnv.HOME = homeDir;
  workerEnv.USERPROFILE = homeDir;

  const thread = new NodeWorker(duckdbNodeCjsPath, {
    workerData: { mod: workerModPath, name: 'duckdb-node', type: 'commonjs' },
    env: workerEnv,
  });
  const listeners = new Map<string, Set<(ev: unknown) => void>>();
  const emit = (type: string, ev: unknown) => {
    for (const fn of listeners.get(type) ?? []) fn(ev);
  };
  thread.on('message', (data) => emit('message', { type: 'message', data }));
  thread.on('error', (err) => emit('error', { type: 'error', message: err.message, error: err }));
  thread.on('exit', () => emit('close', { type: 'close' }));

  return {
    addEventListener(type: string, fn: (ev: unknown) => void) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(type: string, fn: (ev: unknown) => void) {
      listeners.get(type)?.delete(fn);
    },
    postMessage(data: unknown, transfer?: Transferable[]) {
      thread.postMessage(data, transfer as never);
    },
    terminate() {
      void thread.terminate();
    },
  } as unknown as globalThis.Worker;
}

/**
 * Starts a local loopback static server for `public/duckdb-ext` only during tests that exercise
 * `LOAD parquet` (verifies U8 using the exact self-hosted signed extension in the repo).
 */
export async function createNodeDuckDb(loadParquet = true): Promise<NodeDuckDbHandle> {
  const duckdbNodeCjsPath = require.resolve('@duckdb/duckdb-wasm');
  const distDir = dirname(duckdbNodeCjsPath);
  const workerPath = join(distDir, 'duckdb-node-eh.worker.cjs');
  const wasmPath = join(distDir, 'duckdb-eh.wasm');

  const duckdbHome = resolve(
    process.cwd(),
    `.cache/duckdb-home-${process.pid}-${Math.random().toString(16).slice(2, 8)}`,
  );
  mkdirSync(duckdbHome, { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = duckdbHome;
  process.env.USERPROFILE = duckdbHome;
  const logger = new duckdb.VoidLogger();
  const worker = createNodeWebWorkerShim(duckdbNodeCjsPath, workerPath, duckdbHome);
  const db = new duckdb.AsyncDuckDB(logger, worker);
  await db.instantiate(wasmPath, null);
  await db.open(ENGINE_OPEN_CONFIG as duckdb.DuckDBConfig);
  const conn = await db.connect();

  const restoreEnv = () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  };

  let server: ReturnType<typeof createServer> | null = null;
  if (loadParquet) {
    try {
      const extFilePath = resolve(
        process.cwd(),
        `public/duckdb-ext/${DUCKDB_VERSION}/wasm_eh/parquet.duckdb_extension.wasm`,
      );
      const extBytes = readFileSync(extFilePath);
      server = createServer((req, res) => {
        if (req.url?.includes('parquet.duckdb_extension.wasm')) {
          res.writeHead(200, { 'Content-Type': 'application/wasm', 'Content-Length': extBytes.byteLength });
          res.end(extBytes);
        } else {
          res.writeHead(404);
          res.end();
        }
      });
      await new Promise<void>((resolveListen) => {
        server?.listen(0, '127.0.0.1', () => resolveListen());
      });
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Failed to bind local test extension server');
      await conn.query(`SET custom_extension_repository = 'http://127.0.0.1:${addr.port}/duckdb-ext'`);
      await conn.query('LOAD parquet');
    } catch (error) {
      restoreEnv();
      await conn.close().catch(() => undefined);
      await db.terminate().catch(() => undefined);
      if (server) {
        await new Promise<void>((resClose) => server?.close(() => resClose()));
      }
      rmSync(duckdbHome, { recursive: true, force: true });
      throw error;
    }
  }
  restoreEnv();

  const verRes = await conn.query('PRAGMA version');
  const duckdbVersion = String(verRes.toArray()[0]?.toJSON().library_version ?? DUCKDB_VERSION);

  return {
    db,
    conn,
    duckdbVersion,
    async close() {
      await conn.close().catch(() => undefined);
      await db.terminate().catch(() => undefined);
      if (server) {
        await new Promise<void>((resClose) => server?.close(() => resClose()));
      }
      rmSync(duckdbHome, { recursive: true, force: true });
    },
  };
}
