// Loads DuckDB-WASM through the engine service worker (ADR-019) and the self-hosted parquet extension (ADR-020).
// Framework-free: the browser specifics come in through EnginePlatform, so this runs under Node in unit tests.

import { DUCKDB_VERSION } from './config';
import { type LoadStage, runStage, STAGE_TIMEOUT_MS } from './stages';

/** Options passed to DuckDB's open(). Numerics must not cross into JS as lossy doubles (CLAUDE.md, Numerics). */
export const ENGINE_OPEN_CONFIG = {
  query: { castBigIntToDouble: false, castDecimalToDouble: false },
  allowUnsignedExtensions: false,
} as const;

export interface EngineRow {
  toJSON(): Record<string, unknown>;
}

export interface EngineQueryResult {
  toArray(): EngineRow[];
}

export interface EngineConnection {
  query(sql: string): Promise<EngineQueryResult>;
  close(): Promise<unknown>;
}

export interface EngineDatabase<C extends EngineConnection = EngineConnection> {
  instantiate(wasmUrl: string): Promise<unknown>;
  open(config: typeof ENGINE_OPEN_CONFIG): Promise<void>;
  connect(): Promise<C>;
  terminate(): Promise<void>;
}

/**
 * Where the engine wasm came from. 'service-worker': jsDelivr through our service worker, SRI-checked and cached.
 * 'cdn-direct': the ADR-019 fallback for windows without service workers, with no integrity check.
 */
export type EngineSource = 'service-worker' | 'cdn-direct';

export type ServiceWorkerOutcome =
  { readonly controlled: true } | { readonly controlled: false; readonly reason: string };

export interface EnginePlatform<D extends EngineDatabase> {
  /** Absolute same-origin URL of the engine wasm, answered by the service worker. */
  readonly wasmUrl: string;
  /** Direct CDN URL, used only when the window has no service worker. */
  readonly directWasmUrl: string;
  /** Absolute URL of the extension repository on our own origin. */
  readonly extensionRepository: string;
  /**
   * Registers the engine service worker and resolves once it controls the page, or reports that service workers are
   * unavailable in this window. A worker that registers but never takes control is a hang, caught by the timeout.
   */
  ensureServiceWorker(signal: AbortSignal): Promise<ServiceWorkerOutcome>;
  /** Makes the service worker download, SRI-check and cache the engine, so failures get a clear reason. */
  prefetchEngine(signal: AbortSignal): Promise<void>;
  /** Starts the DuckDB worker. Called after the service-worker stage, so the worker is controlled when possible. */
  createDatabase(): D;
}

export type EngineProgress =
  | { readonly stage: LoadStage; readonly status: 'started' }
  | { readonly stage: LoadStage; readonly status: 'done'; readonly ms: number };

export interface LoadEngineOptions {
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: EngineProgress) => void;
  readonly timeoutsMs?: Partial<Record<LoadStage, number>>;
  readonly now?: () => number;
}

export interface LoadedEngine<D extends EngineDatabase> {
  readonly db: D;
  readonly conn: Awaited<ReturnType<D['connect']>>;
  readonly duckdbVersion: string;
  readonly loadedExtensions: readonly string[];
  readonly engineSource: EngineSource;
  /** Why the service worker could not be used. Set only when engineSource is 'cdn-direct'. */
  readonly fallbackReason?: string;
  readonly timingsMs: Readonly<Partial<Record<LoadStage, number>>>;
}

/** Quotes a value as a SQL string literal. */
export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function firstValue(result: EngineQueryResult): unknown {
  const row = result.toArray()[0]?.toJSON();
  return row === undefined ? undefined : Object.values(row)[0];
}

export async function loadEngine<D extends EngineDatabase>(
  platform: EnginePlatform<D>,
  options: LoadEngineOptions = {},
): Promise<LoadedEngine<D>> {
  const signal = options.signal ?? new AbortController().signal;
  const now = options.now ?? (() => performance.now());
  const timingsMs: Partial<Record<LoadStage, number>> = {};

  async function stage<T>(name: LoadStage, task: () => Promise<T>, timeoutOverrideMs?: number): Promise<T> {
    options.onProgress?.({ stage: name, status: 'started' });
    const t0 = now();
    const timeoutMs = timeoutOverrideMs ?? options.timeoutsMs?.[name] ?? STAGE_TIMEOUT_MS[name];
    const value = await runStage(name, timeoutMs, task, signal);
    const ms = Math.round(now() - t0);
    timingsMs[name] = ms;
    options.onProgress?.({ stage: name, status: 'done', ms });
    return value;
  }

  let db: D | undefined;
  try {
    const serviceWorker = await stage('service-worker', () => platform.ensureServiceWorker(signal));
    let wasmUrl = platform.directWasmUrl;
    if (serviceWorker.controlled) {
      await stage('engine-download', () => platform.prefetchEngine(signal));
      wasmUrl = platform.wasmUrl;
    }
    // Without a service worker (`cdn-direct`), `instantiate` performs both the CDN download and WASM
    // compilation, so reserve the combined download + compile budget unless the caller supplied one.
    const instantiateTimeoutMs =
      !serviceWorker.controlled && options.timeoutsMs?.instantiate === undefined
        ? STAGE_TIMEOUT_MS['engine-download'] + STAGE_TIMEOUT_MS.instantiate
        : undefined;
    // Creating the worker sits inside the stage: a CSP block on the worker script must be reported as this stage.
    const database = await stage(
      'instantiate',
      async () => {
        const created = platform.createDatabase();
        db = created;
        await created.instantiate(wasmUrl);
        return created;
      },
      instantiateTimeoutMs,
    );
    await stage('open', () => database.open(ENGINE_OPEN_CONFIG));
    const conn = (await stage('connect', () => database.connect())) as Awaited<ReturnType<D['connect']>>;
    const duckdbVersion = await stage('version', async () => {
      const version = String(firstValue(await conn.query('SELECT version()')));
      if (version !== DUCKDB_VERSION) {
        throw new Error(`the engine reports DuckDB ${version}, but ${DUCKDB_VERSION} is pinned`);
      }
      return version;
    });
    const loadedExtensions = await stage('parquet', async () => {
      await conn.query(`SET custom_extension_repository = ${sqlStringLiteral(platform.extensionRepository)}`);
      await conn.query('LOAD parquet');
      const rows = await conn.query(
        'SELECT extension_name FROM duckdb_extensions() WHERE loaded ORDER BY extension_name',
      );
      const names = rows.toArray().map((row) => String(row.toJSON().extension_name));
      if (!names.includes('parquet')) throw new Error('DuckDB does not list parquet as loaded');
      return names;
    });
    const source = serviceWorker.controlled
      ? { engineSource: 'service-worker' as const }
      : { engineSource: 'cdn-direct' as const, fallbackReason: serviceWorker.reason };
    return { db: database, conn, duckdbVersion, loadedExtensions, ...source, timingsMs };
  } catch (error) {
    // Every failure above comes out of runStage as an EngineLoadError with its stage.
    await db?.terminate().catch(() => undefined);
    throw error;
  }
}
