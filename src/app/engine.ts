// App-level engine state: starts the DuckDB loader once and exposes its progress to the UI.
import { useSyncExternalStore } from 'react';
import type { EngineDatabase, EngineSource, LoadedEngine } from '@/engine/duckdb/loader';
import { describeError, EngineLoadError, type LoadStage } from '@/engine/duckdb/stages';

export type EngineState =
  | { readonly status: 'loading'; readonly stage: LoadStage | null }
  | {
      readonly status: 'ready';
      readonly duckdbVersion: string;
      readonly loadedExtensions: readonly string[];
      readonly engineSource: EngineSource;
      readonly fallbackReason: string | null;
      readonly totalMs: number;
    }
  | { readonly status: 'failed'; readonly stage: LoadStage | null; readonly message: string };

let state: EngineState = { status: 'loading', stage: null };
let started = false;
let loaded: LoadedEngine<EngineDatabase> | null = null;
const listeners = new Set<() => void>();

function setState(next: EngineState): void {
  state = next;
  for (const listener of listeners) listener();
}

/** The loaded engine, for later milestones. Null until the status is 'ready'. */
export function getLoadedEngine(): LoadedEngine<EngineDatabase> | null {
  return loaded;
}

/** Starts loading the engine. Does nothing while a load is running or after success. */
export function startEngine(): void {
  if (started) return;
  started = true;
  setState({ status: 'loading', stage: null });
  const t0 = performance.now();
  void (async () => {
    try {
      // Lazy chunk: DuckDB's JS is not part of the first bundle.
      const [{ loadEngine }, { createBrowserPlatform }] = await Promise.all([
        import('@/engine/duckdb/loader'),
        import('@/engine/duckdb/browser'),
      ]);
      const engine = await loadEngine(createBrowserPlatform(), {
        onProgress: (event) => {
          if (event.status === 'started') setState({ status: 'loading', stage: event.stage });
        },
      });
      loaded = engine;
      setState({
        status: 'ready',
        duckdbVersion: engine.duckdbVersion,
        loadedExtensions: engine.loadedExtensions,
        engineSource: engine.engineSource,
        fallbackReason: engine.fallbackReason ?? null,
        totalMs: Math.round(performance.now() - t0),
      });
    } catch (error) {
      started = false;
      setState({
        status: 'failed',
        stage: error instanceof EngineLoadError ? error.stage : null,
        message:
          error instanceof EngineLoadError ? error.message : `The engine code could not load: ${describeError(error)}`,
      });
    }
  })();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useEngineState(): EngineState {
  return useSyncExternalStore(subscribe, () => state);
}
