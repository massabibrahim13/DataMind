// M1 real-browser performance & memory benchmark (TESTING_STRATEGY §9, NFR-PERF-003, U5).
// Serves dist/ with enforced public/_headers (scripts/serve-dist.ts --report-csp), drives the
// production /library/import UI in headless Chromium/Edge, and writes raw JSON to tests/bench/results/.
// Run: npm run bench
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GEN_DIR = join(ROOT, 'tests', 'fixtures', 'generated');
const M0_DATA_DIR = join(ROOT, 'spikes', 'm0-feasibility', '.data');
const RESULTS_DIR = join(ROOT, 'tests', 'bench', 'results');
const PORT = 4178;
const BASE_URL = `http://localhost:${PORT}`;

interface BenchTarget {
  readonly id: string;
  readonly path: string;
  readonly mimeType: string;
  readonly tier: 'comfortable' | 'large';
  readonly notes: string;
}

function resolveTargets(): BenchTarget[] {
  const candidates: BenchTarget[] = [
    {
      id: 'csv_100k_x_20',
      path: join(GEN_DIR, 'bench_100k_x_20.csv'),
      mimeType: 'text/csv',
      tier: 'comfortable',
      notes: 'NFR-PERF-003 target (<5s preview, <15s to v1)',
    },
    {
      id: 'csv_retail_1m',
      path: join(M0_DATA_DIR, 'csv', 'retail_1m.csv'),
      mimeType: 'text/csv',
      tier: 'comfortable',
      notes: 'Comfortable CSV upper bound (1M rows x 12 cols)',
    },
    {
      id: 'csv_text_heavy_1m_u5',
      path: join(GEN_DIR, 'text_heavy_1m.csv'),
      mimeType: 'text/csv',
      tier: 'large',
      notes: 'U5 text-heavy 1M-row CSV (~145.6 MB, long ~125-char strings)',
    },
    {
      id: 'xlsx_orders_50k',
      path: join(M0_DATA_DIR, 'excel', 'orders_50k.xlsx'),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      tier: 'comfortable',
      notes: 'Comfortable XLSX upper bound (50k rows x 12 cols = 600k cells)',
    },
    {
      id: 'xlsx_orders_300k',
      path: join(M0_DATA_DIR, 'excel', 'orders_300k.xlsx'),
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      tier: 'large',
      notes: 'Large XLSX mid-tier (300k rows x 12 cols = 3.6M cells)',
    },
    {
      id: 'csv_retail_5m',
      path: join(M0_DATA_DIR, 'csv', 'retail_5m.csv'),
      mimeType: 'text/csv',
      tier: 'large',
      notes: 'Large CSV upper bound (5M rows x 12 cols, ~397 MB)',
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

async function waitReadyOrThrow(page: import('@playwright/test').Page, pageErrors: string[]): Promise<void> {
  const status = page.getByTestId('engine-status');
  await status.waitFor({ state: 'visible', timeout: 30_000 });
  await page.waitForFunction(
    () => {
      const el = document.querySelector('[data-testid="engine-status"]');
      const s = el?.getAttribute('data-engine-state');
      return s === 'ready' || s === 'failed';
    },
    undefined,
    { timeout: 200_000 },
  );
  const state = await status.getAttribute('data-engine-state');
  if (state !== 'ready') {
    const txt = await status.textContent().catch(() => '');
    throw new Error(`Engine failed (${state}): ${txt}; errors=${JSON.stringify(pageErrors)}`);
  }
}

async function main(): Promise<void> {
  const filterArg = process.argv.find((a) => a.startsWith('--filter='))?.slice('--filter='.length);
  const allTargets = resolveTargets();
  const targets = filterArg ? allTargets.filter((t) => t.id.includes(filterArg)) : allTargets;
  if (targets.length === 0) {
    throw new Error('No benchmark fixtures found on D:. Run `node scripts/fixtures/generate.ts --large` first.');
  }

  const server = spawn(process.execPath, [join(ROOT, 'scripts', 'serve-dist.ts'), '--report-csp'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  server.stderr?.on('data', (chunk) => {
    serverErr += String(chunk);
  });

  const profileDir = join(ROOT, '.cache', 'bench-profile');
  rmSync(profileDir, { recursive: true, force: true });
  mkdirSync(profileDir, { recursive: true });

  const channel = process.env.CI ? undefined : (process.env.DM_BROWSER_CHANNEL ?? 'msedge');
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    ...(channel ? { channel } : {}),
  });

  const results: Array<Record<string, unknown>> = [];
  const localWasmPath = join(ROOT, 'node_modules', '@duckdb', 'duckdb-wasm', 'dist', 'duckdb-eh.wasm');
  if (existsSync(localWasmPath)) {
    const wasmBytes = readFileSync(localWasmPath);
    await context.route('https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/dist/duckdb-eh.wasm', (route) =>
      route.fulfill({
        status: 200,
        contentType: 'application/wasm',
        headers: { 'access-control-allow-origin': '*' },
        body: wasmBytes,
      }),
    );
  }

  try {
    await waitForServer(BASE_URL);

    for (const target of targets) {
      const byteSize = statSync(target.path).size;
      console.error(`[bench] Starting ${target.id} (${(byteSize / 1_000_000).toFixed(2)} MB)...`);
      const page = await context.newPage();
      const cspViolations: string[] = [];
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') pageErrors.push(msg.text());
      });

      await page.addInitScript(() => {
        (window as unknown as { __dmCsp: string[] }).__dmCsp = [];
        document.addEventListener('securitypolicyviolation', (e) => {
          (window as unknown as { __dmCsp: string[] }).__dmCsp.push(`${e.effectiveDirective}: ${e.blockedURI}`);
        });
      });

      try {
        await page.goto(`${BASE_URL}/library/import`, { waitUntil: 'domcontentloaded' });
        await waitReadyOrThrow(page, pageErrors);

        const tChoose = performance.now();
        await page.getByTestId('import-file-input').setInputFiles(target.path);
        const step1Outcome = await Promise.race([
          page
            .getByTestId('import-step-2')
            .waitFor({ timeout: 240_000 })
            .then(() => 'step2' as const),
          page
            .getByTestId('ingest-error-card')
            .waitFor({ timeout: 240_000 })
            .then(() => 'error' as const),
        ]);
        if (step1Outcome === 'error') {
          const card = page.getByTestId('ingest-error-card');
          const code = await card.getAttribute('data-error-code');
          const msg = (await card.textContent())?.trim();
          throw new Error(`Step 1 failed for ${target.id} [${code}]: ${msg}`);
        }
        const timeToPreviewMs = Math.round(performance.now() - tChoose);
        console.error(`[bench] ${target.id}: preview in ${timeToPreviewMs} ms`);

        // Resolve any blocking decisions if surfaced (e.g., date order or sheet selection)
        const continueBtn = page.getByTestId('wizard-continue-step-3');
        if (await continueBtn.isDisabled()) {
          const radios = page.locator('[data-testid="blocking-decisions-panel"] input[type="radio"]');
          const count = await radios.count();
          if (count > 0) {
            await radios.first().check();
          }
        }
        await continueBtn.waitFor({ state: 'visible', timeout: 30_000 });
        await continueBtn.click();
        await page.getByTestId('import-step-3').waitFor({ timeout: 15_000 });

        const largeCheckbox = page.getByTestId('confirm-large-checkbox');
        const requiredLargeConfirm = await largeCheckbox.isVisible().catch(() => false);
        if (requiredLargeConfirm) {
          await largeCheckbox.check();
        }

        const tImport = performance.now();
        await page.getByTestId('confirm-import-button').click();
        const step3Outcome = await Promise.race([
          page.waitForURL(/\/library\/ds_/, { timeout: 600_000, waitUntil: 'commit' }).then(() => 'imported' as const),
          page
            .getByTestId('ingest-error-card')
            .waitFor({ timeout: 600_000 })
            .then(() => 'error' as const),
        ]);
        if (step3Outcome === 'error') {
          const card = page.getByTestId('ingest-error-card');
          const code = await card.getAttribute('data-error-code');
          const msg = (await card.textContent())?.trim();
          throw new Error(`Step 3 import failed for ${target.id} [${code}]: ${msg}`);
        }
        await page.getByTestId('dataset-detail-view').waitFor({ timeout: 60_000 });
        const timeToV1Ms = Math.round(performance.now() - tImport);
        console.error(`[bench] ${target.id}: imported in ${timeToV1Ms} ms`);

        const storageText = (await page.getByTestId('storage-footer-bytes').textContent())?.trim() ?? '';
        const perfMem = await page.evaluate(() => {
          const m = (performance as unknown as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
          const csp = (window as unknown as { __dmCsp?: string[] }).__dmCsp ?? [];
          return {
            usedHeapMiB: m ? Number((m.usedJSHeapSize / (1024 * 1024)).toFixed(1)) : null,
            totalHeapMiB: m ? Number((m.totalJSHeapSize / (1024 * 1024)).toFixed(1)) : null,
            csp,
          };
        });
        cspViolations.push(...perfMem.csp);

        // Clean up OPFS/IndexedDB before next benchmark case
        await page.getByTestId('detail-delete-button').click();
        await page.getByTestId('confirm-delete-dataset').click();
        try {
          await page.waitForURL(/\/library$/, { timeout: 30_000, waitUntil: 'commit' });
        } catch (err) {
          const currentUrl = page.url();
          const alertText = await page
            .locator('[data-testid="delete-dataset-dialog"] [role="alert"]')
            .textContent()
            .catch(() => null);
          throw new Error(
            `Delete navigation failed for ${target.id} (url=${currentUrl}, dialogAlert=${alertText ?? 'none'}, errors=${JSON.stringify(pageErrors)}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const entry = {
          id: target.id,
          bytes: byteSize,
          mb: Number((byteSize / 1_000_000).toFixed(2)),
          expectedTier: target.tier,
          requiredLargeConfirm,
          timeToPreviewMs,
          timeToV1Ms,
          totalEndToEndMs: timeToPreviewMs + timeToV1Ms,
          storageFooterAfterImport: storageText,
          jsHeapUsedMiB: perfMem.usedHeapMiB,
          jsHeapTotalMiB: perfMem.totalHeapMiB,
          cspViolations: cspViolations.length,
          notes: target.notes,
        };
        results.push(entry);
        console.log(JSON.stringify(entry));
      } finally {
        await page.close();
      }
    }
  } catch (err) {
    if (serverErr.trim().length > 0) console.error('[bench] server stderr:', serverErr.trim());
    throw err;
  } finally {
    await context.close();
    rmSync(profileDir, { recursive: true, force: true });
    server.kill();
  }

  mkdirSync(RESULTS_DIR, { recursive: true });
  const dateTag = new Date().toISOString().slice(0, 10);
  const outPath = join(RESULTS_DIR, `${dateTag}-m1.json`);
  writeFileSync(
    outPath,
    `${JSON.stringify(
      {
        recordedAt: new Date().toISOString(),
        browserChannel: channel ?? 'chromium',
        results,
      },
      null,
      2,
    )}\n`,
    'utf8',
  );
  console.log(`Saved benchmark results to ${outPath}`);
}

void main().catch((err) => {
  console.error(err);
  process.exit(1);
});
