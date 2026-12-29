// M2 real-browser profiling performance & memory benchmark (NFR-PERF, Decision D & §6):
// Serves dist/ with enforced public/_headers (scripts/serve-dist.ts --report-csp), drives the
// production UI in headless Chromium/Edge across:
//   1. 100,000 rows x 20 columns CSV (exact mode)
//   2. 1,000,000 text-heavy rows CSV (exact mode)
//   3. 5,000,000 rows x 12 columns CSV (auto sampled mode: exact linear + 100k stride + HLL distinct)
// Writes raw measurements to tests/bench/results/2026-12-29-m2.json.
// Run: npm run bench:m2
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GEN_DIR = join(ROOT, 'tests', 'fixtures', 'generated');
const M0_DATA_DIR = join(ROOT, 'spikes', 'm0-feasibility', '.data');
const RESULTS_DIR = join(ROOT, 'tests', 'bench', 'results');
const PORT = 4179;
const BASE_URL = `http://localhost:${PORT}`;

interface BenchTarget {
  readonly id: string;
  readonly path: string;
  readonly tier: 'comfortable' | 'large';
  readonly notes: string;
}

function resolveTargets(): BenchTarget[] {
  const candidates: BenchTarget[] = [
    {
      id: 'csv_100k_x_20',
      path: join(GEN_DIR, 'bench_100k_x_20.csv'),
      tier: 'comfortable',
      notes: '100,000 rows x 20 columns CSV (exact full scan)',
    },
    {
      id: 'csv_text_heavy_1m',
      path: join(GEN_DIR, 'text_heavy_1m.csv'),
      tier: 'large',
      notes: '1,000,000 text-heavy rows CSV (~145.6 MB, exact full scan at <= 1M cutoff)',
    },
    {
      id: 'csv_retail_5m_x_12',
      path: join(M0_DATA_DIR, 'csv', 'retail_5m.csv'),
      tier: 'large',
      notes: '5,000,000 rows x 12 columns CSV (~397 MB, auto sampled mode: exact linear + 100k stride + HLL)',
    },
  ];
  return candidates.filter((c) => existsSync(c.path));
}

async function waitForServer(url: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitReady(page: import('@playwright/test').Page): Promise<void> {
  const status = page.getByTestId('engine-status');
  await status.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const s = document.querySelector('[data-testid="engine-status"]')?.getAttribute('data-engine-state');
      return s === 'ready' || s === 'failed';
    },
    undefined,
    { timeout: 180_000 },
  );
  const state = await status.getAttribute('data-engine-state');
  if (state !== 'ready') throw new Error(`Engine failed: ${await status.textContent()}`);
}

async function main(): Promise<void> {
  const targets = resolveTargets();
  if (targets.length === 0) {
    throw new Error('No M2 benchmark fixtures found on D:.');
  }
  mkdirSync(RESULTS_DIR, { recursive: true });

  const server = spawn(process.execPath, [join(ROOT, 'scripts', 'serve-dist.ts'), '--report-csp'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr?.on('data', (d) => {
    serverErr += String(d);
  });

  const localWasmPath = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist', 'duckdb-eh.wasm');
  const localWasmBytes = existsSync(localWasmPath) ? readFileSync(localWasmPath) : null;

  const profileDir = join(ROOT, '.cache', 'bench-m2-profile');
  const results: Array<Record<string, unknown>> = [];

  try {
    await waitForServer(`${BASE_URL}/`);

    for (const target of targets) {
      rmSync(profileDir, { recursive: true, force: true });
      mkdirSync(profileDir, { recursive: true });

      const sizeBytes = statSync(target.path).size;
      const context = await chromium.launchPersistentContext(profileDir, {
        channel: process.env.DM_BROWSER_CHANNEL ?? 'msedge',
        headless: true,
        args: ['--js-flags=--expose-gc'],
      });
      if (localWasmBytes) {
        await context.route('https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/dist/duckdb-eh.wasm', (route) =>
          route.fulfill({
            status: 200,
            contentType: 'application/wasm',
            headers: { 'access-control-allow-origin': '*' },
            body: localWasmBytes,
          }),
        );
      }
      const page = context.pages()[0] ?? (await context.newPage());
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      try {
        await page.goto(`${BASE_URL}/library/import`, { waitUntil: 'domcontentloaded' });
        await waitReady(page);

        const tImport0 = performance.now();
        await page.getByTestId('import-file-input').setInputFiles(target.path);
        await page.getByTestId('import-step-2').waitFor({ state: 'visible', timeout: 240_000 });
        await page.getByTestId('wizard-continue-step-3').click();
        await page.getByTestId('import-step-3').waitFor({ state: 'visible', timeout: 30_000 });

        const largeCheckbox = page.getByTestId('confirm-large-checkbox');
        if (await largeCheckbox.isVisible().catch(() => false)) {
          await largeCheckbox.check();
        }
        await page.getByTestId('confirm-import-button').click();
        await page.waitForURL(/\/library\/ds_/, { timeout: 600_000, waitUntil: 'commit' });
        await page.getByTestId('dataset-detail-view').waitFor({ state: 'visible', timeout: 60_000 });
        const importMs = Math.round(performance.now() - tImport0);

        // Trigger Quality tab profiling and time until summary strip renders
        const tProfile0 = performance.now();
        await page.getByTestId('tab-quality').click();
        await page.getByTestId('quality-summary-strip').waitFor({ state: 'visible', timeout: 600_000 });
        const profileWallMs = Math.round(performance.now() - tProfile0);

        const samplingBanner = (await page.getByTestId('quality-sampling-banner').textContent()) ?? '';
        const summaryText = (await page.getByTestId('quality-summary-strip').textContent()) ?? '';

        const heapMiB = await page.evaluate(() => {
          const m = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
          return m ? Number((m.usedJSHeapSize / (1024 * 1024)).toFixed(1)) : null;
        });

        const cspRes = await fetch(`${BASE_URL}/__csp-reports`);
        const cspReports = (await cspRes.json()) as unknown[];

        const entry = {
          id: target.id,
          notes: target.notes,
          fileSizeMB: Number((sizeBytes / 1_000_000).toFixed(2)),
          tier: target.tier,
          importMs,
          profileWallMs,
          jsHeapMiB: heapMiB,
          samplingDisclosure: samplingBanner.trim(),
          summarySnapshot: summaryText.replace(/\s+/g, ' ').trim(),
          cspViolationCount: cspReports.length,
          pageErrors,
          ok: pageErrors.length === 0 && cspReports.length === 0,
        };
        results.push(entry);
        console.log(
          `[bench:m2] ${target.id} (${entry.fileSizeMB} MB): import ${importMs} ms, profile ${profileWallMs} ms, heap ${heapMiB ?? 'n/a'} MiB, csp ${cspReports.length}`,
        );
      } finally {
        await context.close();
        rmSync(profileDir, { recursive: true, force: true });
      }
    }

    const outPath = join(RESULTS_DIR, '2026-12-29-m2.json');
    writeFileSync(
      outPath,
      `${JSON.stringify(
        {
          recordedAt: new Date().toISOString(),
          browserChannel: process.env.DM_BROWSER_CHANNEL ?? 'msedge',
          results,
        },
        null,
        2,
      )}\n`,
      'utf8',
    );
    console.log(`Saved M2 benchmark results to ${outPath}`);
  } finally {
    server.kill();
    if (serverErr.trim()) console.error(serverErr);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
