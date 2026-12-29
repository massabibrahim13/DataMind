import { describe, expect, it, vi } from 'vitest';
import {
  type ENGINE_OPEN_CONFIG,
  type EngineConnection,
  type EngineDatabase,
  type EnginePlatform,
  type EngineProgress,
  type EngineQueryResult,
  loadEngine,
  sqlStringLiteral,
} from './loader';
import { LOAD_STAGES } from './stages';

function result(rows: Array<Record<string, unknown>>): EngineQueryResult {
  return { toArray: () => rows.map((row) => ({ toJSON: () => row })) };
}

interface FakeOptions {
  serviceWorker?: false;
  version?: string;
  loaded?: string[];
  hang?: 'service-worker' | 'engine-download' | 'instantiate' | 'open' | 'connect';
  createThrows?: Error;
}

function fakePlatform(options: FakeOptions = {}) {
  const never = () => new Promise<never>(() => {});
  const queries: string[] = [];
  const conn: EngineConnection = {
    query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.startsWith('SELECT version()')) return result([{ 'version()': options.version ?? 'v1.4.3' }]);
      if (sql.includes('duckdb_extensions()')) {
        return result((options.loaded ?? ['core_functions', 'parquet']).map((extension_name) => ({ extension_name })));
      }
      return result([]);
    }),
    close: vi.fn(async () => undefined),
  };
  const db = {
    instantiate: vi.fn((_url: string) => (options.hang === 'instantiate' ? never() : Promise.resolve(null))),
    open: vi.fn((_config: typeof ENGINE_OPEN_CONFIG) => (options.hang === 'open' ? never() : Promise.resolve())),
    connect: vi.fn(() => (options.hang === 'connect' ? never() : Promise.resolve(conn))),
    terminate: vi.fn(async () => undefined),
  } satisfies EngineDatabase;
  const platform: EnginePlatform<typeof db> = {
    wasmUrl: 'https://app.example/engine/1.32.0/duckdb-eh.wasm',
    directWasmUrl: 'https://cdn.example/duckdb-eh.wasm',
    extensionRepository: 'https://app.example/duckdb-ext',
    ensureServiceWorker: vi.fn(() => {
      if (options.hang === 'service-worker') return never();
      return Promise.resolve(
        options.serviceWorker === false
          ? { controlled: false as const, reason: 'no service workers here' }
          : { controlled: true as const },
      );
    }),
    prefetchEngine: vi.fn(() => (options.hang === 'engine-download' ? never() : Promise.resolve())),
    createDatabase: vi.fn(() => {
      if (options.createThrows) throw options.createThrows;
      return db;
    }),
  };
  return { platform, db, conn, queries };
}

const fastTimeouts = Object.fromEntries(LOAD_STAGES.map((stage) => [stage, 20]));

describe('loadEngine', () => {
  it('runs every stage in order and reports the version and loaded extensions', async () => {
    const { platform, db, queries } = fakePlatform();
    const events: EngineProgress[] = [];
    const engine = await loadEngine(platform, { onProgress: (e) => events.push(e) });

    expect(events.filter((e) => e.status === 'started').map((e) => e.stage)).toEqual([...LOAD_STAGES]);
    expect(events.filter((e) => e.status === 'done').map((e) => e.stage)).toEqual([...LOAD_STAGES]);
    expect(engine.duckdbVersion).toBe('v1.4.3');
    expect(engine.loadedExtensions).toEqual(['core_functions', 'parquet']);
    expect(engine.engineSource).toBe('service-worker');
    expect(engine.fallbackReason).toBeUndefined();
    expect(Object.keys(engine.timingsMs)).toEqual([...LOAD_STAGES]);
    expect(db.instantiate).toHaveBeenCalledWith('https://app.example/engine/1.32.0/duckdb-eh.wasm');
    expect(db.terminate).not.toHaveBeenCalled();
    expect(queries).toContain("SET custom_extension_repository = 'https://app.example/duckdb-ext'");
    expect(queries).toContain('LOAD parquet');
  });

  it('falls back to the direct CDN URL without a service worker, and says so (ADR-019)', async () => {
    const { platform, db } = fakePlatform({ serviceWorker: false });
    const events: EngineProgress[] = [];
    const engine = await loadEngine(platform, { onProgress: (e) => events.push(e) });
    expect(platform.prefetchEngine).not.toHaveBeenCalled();
    expect(db.instantiate).toHaveBeenCalledWith('https://cdn.example/duckdb-eh.wasm');
    expect(events.map((e) => e.stage)).not.toContain('engine-download');
    expect(engine.engineSource).toBe('cdn-direct');
    expect(engine.fallbackReason).toBe('no service workers here');
  });

  it('gives cdn-direct instantiate the combined download+compile budget so slow CDN transfers above 60 s do not abort early', async () => {
    vi.useFakeTimers();
    try {
      const { platform, db } = fakePlatform({ serviceWorker: false });
      db.instantiate = vi.fn(
        () =>
          new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), 85_000);
          }),
      );
      const pending = loadEngine(platform);
      await vi.advanceTimersByTimeAsync(85_000);
      const engine = await pending;
      expect(engine.engineSource).toBe('cdn-direct');

      // Still aborts if hung past the combined 180 s budget
      const hung = fakePlatform({ serviceWorker: false, hang: 'instantiate' });
      const hungPromise = loadEngine(hung.platform);
      const assertion = expect(hungPromise).rejects.toMatchObject({
        stage: 'instantiate',
        kind: 'timeout',
      });
      await vi.advanceTimersByTimeAsync(180_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens DuckDB without lossy numeric casts and with extension signature checks on', async () => {
    const { platform, db } = fakePlatform();
    await loadEngine(platform);
    expect(db.open).toHaveBeenCalledWith({
      query: { castBigIntToDouble: false, castDecimalToDouble: false },
      allowUnsignedExtensions: false,
    });
  });

  it('creates the DuckDB worker only after the service worker controls the page', async () => {
    const { platform } = fakePlatform({ hang: 'service-worker' });
    await expect(loadEngine(platform, { timeoutsMs: fastTimeouts })).rejects.toMatchObject({
      stage: 'service-worker',
      kind: 'timeout',
    });
    expect(platform.createDatabase).not.toHaveBeenCalled();
  });

  it.each(['engine-download', 'instantiate', 'open', 'connect'] as const)(
    'fails with a timeout at a hanging %s stage instead of waiting forever',
    async (stage) => {
      const { platform } = fakePlatform({ hang: stage });
      await expect(loadEngine(platform, { timeoutsMs: fastTimeouts })).rejects.toMatchObject({
        name: 'EngineLoadError',
        stage,
        kind: 'timeout',
      });
    },
  );

  it('terminates the database when a later stage fails', async () => {
    const { platform, db } = fakePlatform({ hang: 'open' });
    await expect(loadEngine(platform, { timeoutsMs: fastTimeouts })).rejects.toMatchObject({ stage: 'open' });
    expect(db.terminate).toHaveBeenCalledOnce();
  });

  it('reports a worker that cannot be created as an instantiate failure', async () => {
    const { platform } = fakePlatform({ createThrows: new Error('SecurityError: worker-src') });
    await expect(loadEngine(platform)).rejects.toMatchObject({ stage: 'instantiate', kind: 'failed' });
  });

  it('refuses an engine that reports a different DuckDB version than the pinned one', async () => {
    const { platform, db } = fakePlatform({ version: 'v1.5.0' });
    const error = await loadEngine(platform).catch((e: unknown) => e);
    expect(error).toMatchObject({ stage: 'version', kind: 'failed' });
    expect((error as Error).message).toContain('v1.5.0');
    expect(db.terminate).toHaveBeenCalledOnce();
  });

  it('fails the parquet stage when DuckDB does not list parquet as loaded', async () => {
    const { platform } = fakePlatform({ loaded: ['core_functions'] });
    await expect(loadEngine(platform)).rejects.toMatchObject({ stage: 'parquet', kind: 'failed' });
  });

  it('stops when aborted during a stage', async () => {
    const controller = new AbortController();
    const { platform } = fakePlatform({ hang: 'engine-download' });
    const pending = loadEngine(platform, {
      signal: controller.signal,
      onProgress: (e) => {
        if (e.stage === 'engine-download' && e.status === 'started') queueMicrotask(() => controller.abort());
      },
    });
    await expect(pending).rejects.toMatchObject({ stage: 'engine-download', kind: 'aborted' });
  });
});

describe('sqlStringLiteral', () => {
  it('doubles single quotes', () => {
    expect(sqlStringLiteral("https://a.example/it's")).toBe("'https://a.example/it''s'");
  });
});
