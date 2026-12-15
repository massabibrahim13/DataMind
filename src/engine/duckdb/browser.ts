// Browser implementation of EnginePlatform. Imported lazily by the app, so DuckDB's JS is not in the first bundle.

import * as duckdb from '@duckdb/duckdb-wasm';
import ehWorkerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import {
  ENGINE_CDN_WASM_URL,
  ENGINE_ERROR_HEADER,
  ENGINE_SOURCE_HEADER,
  ENGINE_WASM_PATH,
  EXTENSION_REPOSITORY_PATH,
} from './config';
import type { EnginePlatform, ServiceWorkerOutcome } from './loader';
import { describeError } from './stages';

const SERVICE_WORKER_URL = '/sw.js';

async function ensureServiceWorker(signal: AbortSignal): Promise<ServiceWorkerOutcome> {
  const container = globalThis.navigator?.serviceWorker;
  if (!container) {
    return {
      controlled: false,
      reason: 'this browser window does not allow service workers (some browsers turn them off in private windows)',
    };
  }
  // Listen before registering, so a claim that lands quickly is not missed.
  const controlled = new Promise<void>((resolve) => {
    container.addEventListener('controllerchange', () => resolve(), { once: true, signal });
  });
  try {
    await container.register(SERVICE_WORKER_URL, { scope: '/', updateViaCache: 'none' });
  } catch (error) {
    // For example a SecurityError when the browser blocks storage for this site.
    return { controlled: false, reason: `the browser refused the service worker: ${describeError(error)}` };
  }
  const registration = await container.ready;
  if (container.controller) return { controlled: true };
  // A hard reload (Shift+F5) leaves the page uncontrolled even with an active worker. Ask it to claim the page.
  registration.active?.postMessage({ type: 'claim' });
  await controlled;
  return { controlled: true };
}

async function prefetchEngine(signal: AbortSignal): Promise<void> {
  const response = await fetch(ENGINE_WASM_PATH, { signal, credentials: 'same-origin' });
  if (response.headers.get(ENGINE_SOURCE_HEADER) === null) {
    await response.body?.cancel();
    throw new Error('the engine request was not answered by the engine service worker');
  }
  if (!response.ok) {
    await response.body?.cancel();
    const reason = response.headers.get(ENGINE_ERROR_HEADER) ?? `HTTP ${response.status}`;
    throw new Error(reason);
  }
  // The service worker has verified and cached the bytes. The DuckDB worker fetches them again from that cache.
  await response.body?.cancel();
}

export function createBrowserPlatform(): EnginePlatform<duckdb.AsyncDuckDB> {
  return {
    wasmUrl: new URL(ENGINE_WASM_PATH, globalThis.location.origin).href,
    directWasmUrl: ENGINE_CDN_WASM_URL,
    extensionRepository: new URL(EXTENSION_REPOSITORY_PATH, globalThis.location.origin).href,
    ensureServiceWorker,
    prefetchEngine,
    createDatabase: () => new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(ehWorkerUrl)),
  };
}
