// Guards for the hard constraints in CLAUDE.md that a static check can enforce: the shipped `_headers` policy,
// its agreement with ARCHITECTURE §10.1, the engine pins, and import boundaries.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { headersForPath, parseCsp, parseHeadersFile } from '../../scripts/lib/pages-headers.ts';
import {
  DUCKDB_VERSION,
  ENGINE_CDN_WASM_URL,
  ENGINE_PACKAGE_VERSION,
  ENGINE_WASM_PATH,
} from '../../src/engine/duckdb/config.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');

const rules = parseHeadersFile(read('public/_headers'));
const rootHeaders = headersForPath(rules, '/');
const cspValue = rootHeaders.get('content-security-policy') ?? '';
const csp = parseCsp(cspValue);

describe('public/_headers', () => {
  it('sends the CSP and the other security headers on every path', () => {
    for (const path of ['/', '/library', '/assets/index.js', '/sw.js', '/duckdb-ext/v1.4.3/wasm_eh/x.wasm']) {
      const headers = headersForPath(rules, path);
      expect(headers.get('content-security-policy'), path).toBe(cspValue);
      expect(headers.get('x-content-type-options'), path).toBe('nosniff');
      expect(headers.get('referrer-policy'), path).toBe('no-referrer');
      expect(headers.get('cross-origin-opener-policy'), path).toBe('same-origin');
      expect(headers.get('permissions-policy'), path).toContain('camera=()');
    }
  });

  it('matches the policy documented in ARCHITECTURE §10.1 exactly', () => {
    const architecture = read('docs/ARCHITECTURE.md');
    const documented = architecture.match(/^ {2}Content-Security-Policy: (.+)$/m)?.[1];
    expect(documented).toBeDefined();
    expect(cspValue).toBe(documented);
  });

  it("never allows 'unsafe-eval' anywhere", () => {
    expect(cspValue).not.toContain("'unsafe-eval'");
  });

  it('allows scripts and workers from our own origin only, plus wasm compilation', () => {
    expect(csp.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp.get('worker-src')).toEqual(["'self'"]);
  });

  it('keeps blob: out of connect-src and worker-src', () => {
    expect(csp.get('connect-src')).not.toContain('blob:');
    expect(csp.get('worker-src')).not.toContain('blob:');
  });

  it('allows exactly the documented network hosts, with the engine path pinned to the package version', () => {
    expect(csp.get('connect-src')).toEqual([
      "'self'",
      `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${ENGINE_PACKAGE_VERSION}/`,
      'https://huggingface.co/mlc-ai/',
      'https://*.hf.co',
      'https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/',
    ]);
  });

  it('has no report-uri or report-to: there is no backend to receive reports', () => {
    expect(csp.has('report-uri')).toBe(false);
    expect(csp.has('report-to')).toBe(false);
  });

  it('blocks framing, plugins, base-tag hijacking and form posts', () => {
    expect(csp.get('frame-ancestors')).toEqual(["'none'"]);
    expect(csp.get('object-src')).toEqual(["'none'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('form-action')).toEqual(["'none'"]);
  });

  it('serves sw.js without caching', () => {
    expect(headersForPath(rules, '/sw.js').get('cache-control')).toBe('no-cache');
  });

  it('sets no long-lived caching, because Pages applies the rules to the SPA fallback (OD-14)', () => {
    expect(headersForPath(rules, '/assets/index-abc.js').get('cache-control')).toBeUndefined();
    const cacheValues = rules.flatMap((rule) =>
      rule.set.filter(([name]) => name.toLowerCase() === 'cache-control').map(([, value]) => value),
    );
    for (const value of cacheValues) expect(value).not.toMatch(/immutable|max-age=[1-9]/);
  });
});

describe('engine pins', () => {
  const sw = read('public/sw.js');
  const pkg = JSON.parse(read('package.json'));

  it('pins @duckdb/duckdb-wasm exactly, to the version the app and service worker use', () => {
    expect(pkg.dependencies['@duckdb/duckdb-wasm']).toBe(ENGINE_PACKAGE_VERSION);
    expect(sw).toContain(`const ENGINE_PACKAGE_VERSION = '${ENGINE_PACKAGE_VERSION}';`);
  });

  it('uses the same engine path in the app and the service worker', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: matches the literal template text in sw.js.
    expect(sw).toContain('const ENGINE_PATH = `/engine/${ENGINE_PACKAGE_VERSION}/duckdb-eh.wasm`;');
    expect(ENGINE_WASM_PATH).toBe(`/engine/${ENGINE_PACKAGE_VERSION}/duckdb-eh.wasm`);
  });

  it('fetches the engine with an SRI integrity value from the allowlisted jsDelivr path', () => {
    expect(sw).toMatch(/const ENGINE_INTEGRITY = 'sha256-[A-Za-z0-9+/]{43}=';/);
    expect(sw).toContain('integrity: ENGINE_INTEGRITY');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: matches the literal template text in sw.js.
    expect(sw).toContain('https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${ENGINE_PACKAGE_VERSION}/dist/');
  });

  it('points the no-service-worker fallback at the allowlisted engine path', () => {
    const enginePrefix = csp.get('connect-src')?.find((source) => source.includes('duckdb-wasm@')) ?? '';
    expect(ENGINE_CDN_WASM_URL.startsWith(enginePrefix)).toBe(true);
    expect(sw).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: matches the literal template text in sw.js.
      'const ENGINE_SOURCE = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${ENGINE_PACKAGE_VERSION}/dist/duckdb-eh.wasm`;',
    );
  });

  it('vendors the parquet extension for the same DuckDB version', () => {
    expect(read('scripts/vendor-duckdb-ext.ts')).toContain(`const DUCKDB_VERSION = '${DUCKDB_VERSION}';`);
  });
});

function sourceFiles(dir: string): string[] {
  if (!existsSync(join(ROOT, dir))) return [];
  return readdirSync(join(ROOT, dir), { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name))
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));
}

describe('import boundaries', () => {
  it('keeps React and react-dom out of the framework-free engine, agent, and worker layers', () => {
    const offenders = [...sourceFiles('src/engine'), ...sourceFiles('src/agent'), ...sourceFiles('src/workers')].filter(
      (file) => /from ['"](react|react-dom)(\/[^'"]*)?['"]/.test(read(file)),
    );
    expect(offenders).toEqual([]);
  });

  it('imports WebLLM only from its provider and the LLM worker', () => {
    const allowed = (file: string) =>
      file.startsWith('src/agent/providers/webllm/') || file === 'src/workers/llm.worker.ts';
    const offenders = sourceFiles('src').filter((file) => !allowed(file) && read(file).includes('@mlc-ai/web-llm'));
    expect(offenders).toEqual([]);
  });

  it('imports SheetJS (xlsx) lazily and ONLY inside src/workers/ingest.worker.ts', () => {
    const offenders = sourceFiles('src').filter((file) => {
      if (file === 'src/workers/ingest.worker.ts') return false;
      const src = read(file);
      return /from ['"]xlsx['"]/.test(src) || /import\(['"]xlsx['"]\)/.test(src);
    });
    expect(offenders).toEqual([]);

    const workerSrc = read('src/workers/ingest.worker.ts');
    expect(workerSrc).not.toMatch(/^import\s+[^;]*from\s+['"]xlsx['"]/m);
    expect(workerSrc).toMatch(/import\(['"]xlsx['"]\)/);
  });
});
