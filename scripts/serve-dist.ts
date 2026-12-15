// Serves dist/ the way Cloudflare Pages does for this app, for local and CI end-to-end tests:
// - headers from dist/_headers (copied from public/_headers by Vite), matched per Pages rules
// - a missing file gets the nearest 404.html found walking up from its path, with status 404 and
//   `Cache-Control: no-store`, as Pages answers (measured, FEASIBILITY §9.3). dist/assets/404.html covers /assets/.
// - when there is no such 404.html, unknown paths fall back to index.html with status 200 (Pages SPA behaviour,
//   which needs no top-level 404.html)
// Pages' "pretty URL" redirects (/assets/404.html to /assets/404) are not reproduced; the app does not rely on them.
// `vite preview` ignores _headers, so it must not be used for CSP tests.
//
// Test mode (--report-csp or DM_REPORT_CSP=1) appends `report-uri /__csp` to the CSP, so violations from workers
// and the service worker reach the server. GET /__csp-reports returns them. Enforcement is unchanged: only a
// reporting directive is added. The deployed site has no report-uri (ARCHITECTURE §10.1).
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headersForPath, parseHeadersFile } from './lib/pages-headers.ts';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const PORT = Number(process.env.PORT ?? 4173);
const REPORT_CSP = process.argv.includes('--report-csp') || process.env.DM_REPORT_CSP === '1';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const rules = parseHeadersFile(await readFile(join(DIST, '_headers'), 'utf8'));
const reports: unknown[] = [];

async function resolveFile(pathname: string): Promise<string | null> {
  const decoded = decodeURIComponent(pathname);
  const candidate = normalize(join(DIST, decoded.endsWith('/') ? `${decoded}index.html` : decoded));
  if (candidate !== DIST && !candidate.startsWith(DIST + sep)) return null;
  try {
    return (await stat(candidate)).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

/** The 404.html Pages would serve for a missing path: the nearest one in the path's directories, up to the root. */
async function nearestNotFoundPage(pathname: string): Promise<string | null> {
  let dir = pathname;
  while (dir) {
    dir = dir.slice(0, dir.lastIndexOf('/'));
    const page = await resolveFile(`${dir}/404.html`);
    if (page) return page;
  }
  return null;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  if (REPORT_CSP && url.pathname === '/__csp' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    try {
      const parsed = JSON.parse(body);
      reports.push(parsed['csp-report'] ?? parsed);
    } catch {
      reports.push({ raw: body.slice(0, 500) });
    }
    res.writeHead(204).end();
    return;
  }
  if (REPORT_CSP && url.pathname === '/__csp-reports') {
    if (req.method === 'DELETE') reports.length = 0;
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(reports));
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }

  const found = await resolveFile(url.pathname);
  const notFoundPage = found ? null : await nearestNotFoundPage(url.pathname);
  const file = found ?? notFoundPage ?? join(DIST, 'index.html');
  const headers = headersForPath(rules, url.pathname);
  if (REPORT_CSP && headers.has('content-security-policy')) {
    headers.set('content-security-policy', `${headers.get('content-security-policy')}; report-uri /__csp`);
  }
  if (notFoundPage) headers.set('cache-control', 'no-store');
  headers.set('content-type', MIME[extname(file)] ?? 'application/octet-stream');
  headers.set('content-length', String((await stat(file)).size));
  res.writeHead(notFoundPage ? 404 : 200, Object.fromEntries(headers));
  if (req.method === 'HEAD') res.end();
  else createReadStream(file).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[serve-dist] http://localhost:${PORT} (dist/ with _headers${REPORT_CSP ? ', CSP reports on' : ''})`);
});
