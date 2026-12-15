// Static server for the M0 harness. Emulates Cloudflare Pages `_headers` by applying a
// Content-Security-Policy (enforced or report-only) to every response, and collects CSP
// violation reports (report-uri) from pages AND workers. Throwaway experiment code.
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DIST = join(ROOT, 'dist');
const FIXTURES = join(ROOT, '.data');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.csv': 'text/csv; charset=utf-8',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.svg': 'image/svg+xml',
};

// Candidate production policy: path-scoped sources, no wildcards, no unsafe-eval, no localhost.
const BASE = {
  'default-src': ["'self'"],
  'script-src': ["'self'", "'wasm-unsafe-eval'"],
  'worker-src': ["'self'"],
  'connect-src': [
    "'self'",
    'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/',
    'https://huggingface.co/mlc-ai/',
    'https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/',
  ],
  'img-src': ["'self'", 'data:', 'blob:'],
  'style-src': ["'self'", "'unsafe-inline'"],
  'font-src': ["'self'"],
  'object-src': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'none'"],
  'frame-ancestors': ["'none'"],
};

export const POLICIES = {
  strict: BASE,
  'strict+blob-connect': { ...BASE, 'connect-src': [...BASE['connect-src'], 'blob:'] },
  'strict+blob-worker': { ...BASE, 'worker-src': [...BASE['worker-src'], 'blob:'] },
};

export function policyString(name, extraConnect = []) {
  const p = structuredClone(POLICIES[name]);
  if (!p) throw new Error(`unknown policy ${name}`);
  p['connect-src'].push(...extraConnect);
  const directives = Object.entries(p).map(([k, v]) => `${k} ${v.join(' ')}`);
  directives.push('report-uri /__csp');
  return directives.join('; ');
}

export function startServer({ port = 4173, policy = 'strict', mode = 'enforce', extraConnect = [] } = {}) {
  const reports = [];
  const csp = policyString(policy, extraConnect);
  const cspHeader = mode === 'report-only' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://localhost:${port}`);
    if (req.method === 'POST' && url.pathname === '/__csp') {
      let body = '';
      req.on('data', (c) => {
        body += c;
      });
      req.on('end', () => {
        try {
          reports.push(JSON.parse(body)['csp-report'] ?? JSON.parse(body));
        } catch {
          reports.push({ raw: body.slice(0, 500) });
        }
        res.writeHead(204).end();
      });
      return;
    }
    let file;
    if (url.pathname.startsWith('/fixtures/')) {
      file = normalize(join(FIXTURES, decodeURIComponent(url.pathname.slice('/fixtures/'.length))));
      if (!file.startsWith(FIXTURES)) return res.writeHead(403).end();
    } else {
      file = normalize(join(DIST, decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)));
      if (!file.startsWith(DIST)) return res.writeHead(403).end();
    }
    if (!existsSync(file) || statSync(file).isDirectory()) {
      res.writeHead(404, { [cspHeader]: csp }).end('not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
      'Content-Length': statSync(file).size,
      [cspHeader]: csp,
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cache-Control': url.pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    });
    createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () =>
      resolve({ origin: `http://localhost:${port}`, csp, cspHeader, reports, close: () => new Promise((r) => server.close(r)) }),
    );
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const s = await startServer({ policy: process.env.CSP_POLICY ?? 'strict', mode: process.env.CSP_MODE ?? 'enforce' });
  console.log(`serving ${DIST} at ${s.origin}\n${s.cspHeader}: ${s.csp}`);
}
