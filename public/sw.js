// DataMind engine service worker (ADR-019).
//
// The DuckDB engine wasm (32.7 MiB) is larger than Cloudflare Pages' 25 MiB file limit, so it cannot be hosted with
// the app. This worker answers one same-origin path with the pinned file from jsDelivr, after a Subresource Integrity
// check, and keeps it in the `engine-v1` cache. Nothing else is intercepted: no app shell, no data, no other hosts.
//
// ENGINE_PACKAGE_VERSION and ENGINE_PATH must match src/engine/duckdb/config.ts (checked by a unit test).

const ENGINE_PACKAGE_VERSION = '1.32.0';
const ENGINE_PATH = `/engine/${ENGINE_PACKAGE_VERSION}/duckdb-eh.wasm`;
const ENGINE_SOURCE = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${ENGINE_PACKAGE_VERSION}/dist/duckdb-eh.wasm`;
const ENGINE_INTEGRITY = 'sha256-TCIb+lnBHyTb11DnDJC5JS7KbuxWM5Nuai7HZuVf2Hk=';
const CACHE_NAME = 'engine-v1';

let inflight = null;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Drop other engine caches and entries for engine versions that are no longer pinned.
      for (const name of await caches.keys()) {
        if (name.startsWith('engine-') && name !== CACHE_NAME) await caches.delete(name);
      }
      const cache = await caches.open(CACHE_NAME);
      for (const request of await cache.keys()) {
        if (new URL(request.url).pathname !== ENGINE_PATH) await cache.delete(request);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  // Sent by the page after a hard reload, which leaves it uncontrolled.
  if (event.data?.type === 'claim') event.waitUntil(self.clients.claim());
});

function headerSafe(text) {
  return String(text)
    .replace(/[^\x20-\x7e]/g, ' ')
    .slice(0, 300);
}

async function engineResponse() {
  const cache = await caches.open(CACHE_NAME);
  const hit = await cache.match(ENGINE_PATH);
  if (hit) return hit;
  inflight ??= (async () => {
    // `integrity` makes fetch reject if the bytes differ from the pinned file.
    const source = await fetch(ENGINE_SOURCE, { integrity: ENGINE_INTEGRITY, mode: 'cors', credentials: 'omit' });
    if (!source.ok) throw new Error(`engine download returned HTTP ${source.status}`);
    const body = await source.arrayBuffer();
    const response = new Response(body, {
      headers: { 'Content-Type': 'application/wasm', 'X-DataMind-Engine': 'sw' },
    });
    await cache.put(ENGINE_PATH, response.clone());
    return response;
  })().finally(() => {
    inflight = null;
  });
  return (await inflight).clone();
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname !== ENGINE_PATH) return;
  event.respondWith(
    engineResponse().catch(
      (error) =>
        new Response('engine download failed', {
          status: 502,
          headers: {
            'Content-Type': 'text/plain',
            'X-DataMind-Engine': 'sw',
            'X-DataMind-Engine-Error': headerSafe(`engine download or integrity check failed: ${error}`),
          },
        }),
    ),
  );
});
