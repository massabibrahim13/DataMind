// Node DuckDB-WASM test harness validating U8 (self-hosted parquet extension loads in Node)
// and providing a real DuckDB engine instance for unit and property tests.
import { copyFileSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Worker as NodeWorker } from 'node:worker_threads';
import * as duckdb from '@duckdb/duckdb-wasm';
import { DUCKDB_VERSION } from '@/engine/duckdb/config';
import { ENGINE_OPEN_CONFIG } from '@/engine/duckdb/loader';

const require = createRequire(import.meta.url);

export interface NodeDuckDbOptions {
  readonly loadParquet?: boolean;
  /**
   * When true (default), pre-populates `<duckdbHome>/.duckdb/extensions/...` with the vendored
   * signed `parquet.duckdb_extension.wasm` binary so DuckDB-WASM reads and signature-verifies it
   * directly without spawning its nested `{ eval: true }` HTTP worker on every test file.
   * Set to `false` in `checksum.test.ts` to exercise the full loopback HTTP fetch path (U8).
   */
  readonly preseedExtensionCache?: boolean;
}

export interface NodeDuckDbHandle {
  readonly db: duckdb.AsyncDuckDB;
  readonly conn: duckdb.AsyncDuckDBConnection;
  readonly duckdbVersion: string;
  readonly homeDir: string;
  close(): Promise<void>;
}

interface NodeWebWorkerHandle {
  readonly worker: globalThis.Worker;
  terminateThread(): Promise<void>;
}

function createNodeWebWorkerShim(
  duckdbNodeCjsPath: string,
  workerModPath: string,
  homeDir: string,
): NodeWebWorkerHandle {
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

  let terminationPromise: Promise<void> | null = null;
  const terminateThread = (): Promise<void> => {
    if (!terminationPromise) {
      terminationPromise = thread.terminate().then(() => undefined);
    }
    return terminationPromise;
  };

  const worker = {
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
      void terminateThread().catch(() => undefined);
    },
  } as unknown as globalThis.Worker;

  return { worker, terminateThread };
}

export async function cleanupNodeDuckResources(params: {
  readonly conn?: duckdb.AsyncDuckDBConnection | undefined;
  readonly db?: duckdb.AsyncDuckDB | undefined;
  readonly terminateThread: () => Promise<void>;
  readonly server: ReturnType<typeof createServer> | null;
  readonly duckdbHome: string;
}): Promise<void> {
  let firstError: unknown;

  if (params.conn) {
    try {
      await params.conn.close();
    } catch {
      // Connection may already be closed or detached after an error.
    }
  }

  if (params.db) {
    try {
      await params.db.terminate();
    } catch (err) {
      firstError ??= err;
    }
  }

  try {
    await params.terminateThread();
  } catch (err) {
    firstError ??= err;
  }

  if (params.server) {
    const activeServer = params.server;
    try {
      await new Promise<void>((resClose) => {
        activeServer.close(() => resClose());
      });
    } catch (err) {
      firstError ??= err;
    }
  }

  try {
    rmSync(params.duckdbHome, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (err) {
    firstError ??= err;
  }

  if (firstError) {
    throw firstError;
  }
}

/**
 * Creates an isolated Node DuckDB-WASM instance using the exact production WASM bundle and
 * signed `parquet.duckdb_extension.wasm` binary (`allowUnsignedExtensions: false`).
 */
export async function createNodeDuckDb(options: boolean | NodeDuckDbOptions = true): Promise<NodeDuckDbHandle> {
  const loadParquet = typeof options === 'boolean' ? options : (options.loadParquet ?? true);
  const preseedExtensionCache = typeof options === 'boolean' ? true : (options.preseedExtensionCache ?? true);

  const duckdbNodeCjsPath = require.resolve('@duckdb/duckdb-wasm');
  const distDir = dirname(duckdbNodeCjsPath);
  const workerPath = join(distDir, 'duckdb-node-eh.worker.cjs');
  const wasmPath = join(distDir, 'duckdb-eh.wasm');

  const duckdbHome = resolve(
    process.cwd(),
    `.cache/duckdb-home-${process.pid}-${Math.random().toString(16).slice(2, 10)}`,
  );
  mkdirSync(duckdbHome, { recursive: true });

  const extFilePath = resolve(
    process.cwd(),
    `public/duckdb-ext/${DUCKDB_VERSION}/wasm_eh/parquet.duckdb_extension.wasm`,
  );

  if (loadParquet && preseedExtensionCache) {
    const extCacheDir = join(duckdbHome, '.duckdb', 'extensions', 'duckdb-ext', DUCKDB_VERSION, 'wasm_eh');
    mkdirSync(extCacheDir, { recursive: true });
    copyFileSync(extFilePath, join(extCacheDir, 'parquet.duckdb_extension.wasm'));
  }

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const restoreEnv = () => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  };

  process.env.HOME = duckdbHome;
  process.env.USERPROFILE = duckdbHome;

  const logger = new duckdb.VoidLogger();
  const { worker, terminateThread } = createNodeWebWorkerShim(duckdbNodeCjsPath, workerPath, duckdbHome);
  const db = new duckdb.AsyncDuckDB(logger, worker);
  let conn: duckdb.AsyncDuckDBConnection | undefined;
  let server: ReturnType<typeof createServer> | null = null;

  try {
    await db.instantiate(wasmPath, null);
    await db.open(ENGINE_OPEN_CONFIG as duckdb.DuckDBConfig);
    conn = await db.connect();

    if (loadParquet) {
      if (preseedExtensionCache) {
        await conn.query("SET custom_extension_repository = 'http://127.0.0.1:9/duckdb-ext'");
        await conn.query('LOAD parquet');
      } else {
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
      }
    }
  } catch (error) {
    restoreEnv();
    await cleanupNodeDuckResources({
      conn,
      db,
      terminateThread,
      server,
      duckdbHome,
    }).catch(() => undefined);
    throw error;
  }
  restoreEnv();

  const verRes = await conn.query('PRAGMA version');
  const duckdbVersion = String(verRes.toArray()[0]?.toJSON().library_version ?? DUCKDB_VERSION);
  const activeConn = conn;
  let closed = false;

  return {
    db,
    conn: activeConn,
    duckdbVersion,
    homeDir: duckdbHome,
    async close() {
      if (closed) return;
      closed = true;
      await cleanupNodeDuckResources({
        conn: activeConn,
        db,
        terminateThread,
        server,
        duckdbHome,
      });
    },
  };
}
