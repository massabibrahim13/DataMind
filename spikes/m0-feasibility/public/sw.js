// Experiment: serve the DuckDB wasm from a same-origin URL, fetched from jsDelivr with
// Subresource Integrity (SRI) verification, without blob: URLs. Throwaway spike code.
const CDN = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/dist/duckdb-eh.wasm';
const SRI = 'sha256-TCIb+lnBHyTb11DnDJC5JS7KbuxWM5Nuai7HZuVf2Hk=';
const PATH = '/engine/duckdb-eh.wasm';
let served = 0;
let fromCache = 0;
let lastError = null;
const clientTypes = [];

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname !== PATH) return;
  e.respondWith(
    (async () => {
      if (e.clientId) {
        const c = await self.clients.get(e.clientId);
        clientTypes.push(c ? c.type : 'unknown');
      }
      const cache = await caches.open('engine-v1');
      const hit = await cache.match(PATH);
      if (hit) {
        served++;
        fromCache++;
        return hit;
      }
      const res = await fetch(CDN, { integrity: SRI, mode: 'cors', credentials: 'omit' });
      const body = await res.arrayBuffer();
      const out = new Response(body, { headers: { 'Content-Type': 'application/wasm' } });
      await cache.put(PATH, out.clone());
      served++;
      return out;
    })().catch((err) => {
      lastError = String(err);
      return new Response('engine fetch failed', { status: 502 });
    }),
  );
});

self.addEventListener('message', (e) => {
  e.source.postMessage({ type: 'stats', served, fromCache, lastError, clientTypes });
});
