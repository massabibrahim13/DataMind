// M0 Part B smoke test (ROADMAP). Runs against the local production build with enforced _headers, or against a
// deployment when DM_BASE_URL is set. Each test uses a fresh browser context, so the first load is a cold start.
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import { headersForPath, parseHeadersFile } from '../../scripts/lib/pages-headers.ts';
import {
  assertNoServerCspReports,
  assertRequestsAllowed,
  clearServerCspReports,
  ENGINE_CDN_PREFIX,
  monitor,
  SECTION_LABELS,
  waitForEngineReady,
} from './support';

test.beforeEach(async ({ page, baseURL }) => {
  await clearServerCspReports(page, baseURL);
});

test('serves the security headers from _headers', async ({ page }) => {
  const response = await page.goto('/');
  expect(response?.status()).toBe(200);
  const headers = response?.headers() ?? {};
  // The served policy must be the repository's policy, byte for byte. Local runs also collect worker and service
  // worker violations through report-uri; a deployment has no collector, so this equality is what carries the
  // local result over to it.
  const expected = headersForPath(parseHeadersFile(readFileSync('public/_headers', 'utf8')), '/');
  const served = (headers['content-security-policy'] ?? '').replace(/; report-uri \/__csp$/, '');
  expect(served).toBe(expected.get('content-security-policy'));
  expect(headers['content-security-policy']).toContain("script-src 'self' 'wasm-unsafe-eval'");
  expect(headers['content-security-policy']).toContain("worker-src 'self';");
  expect(headers['content-security-policy']).not.toContain("'unsafe-eval'");
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['referrer-policy']).toBe('no-referrer');
  expect(headers['cross-origin-opener-policy']).toBe('same-origin');
  expect(headers['permissions-policy']).toContain('camera=()');

  // A deep link is answered by the SPA fallback (index.html). It must carry the same policy.
  const deepLink = await page.request.get('/library');
  expect(deepLink.status()).toBe(200);
  expect((deepLink.headers()['content-security-policy'] ?? '').replace(/; report-uri \/__csp$/, '')).toBe(
    expected.get('content-security-policy'),
  );

  const sw = await page.request.get('/sw.js');
  expect(sw.headers()['cache-control']).toBe('no-cache');
  expect(sw.headers()['content-security-policy']).toBeDefined();
});

test('a missing file under /assets/ is a real 404 with the security headers, and deep links still load the app (OD-15)', async ({
  page,
  context,
  baseURL,
}) => {
  const rules = parseHeadersFile(readFileSync('public/_headers', 'utf8'));
  for (const path of ['/assets/index-doesnotexist.js', '/assets/sub/dir/missing.css']) {
    const response = await page.request.get(path);
    expect(response.status(), path).toBe(404);
    const headers = response.headers();
    expect(headers['content-type'], path).toContain('text/html');
    // No-store, so a browser never keeps this answer under the name of an asset that a later deploy may bring back.
    expect(headers['cache-control'], path).toBe('no-store');
    const expected = headersForPath(rules, path);
    expect((headers['content-security-policy'] ?? '').replace(/; report-uri \/__csp$/, ''), path).toBe(
      expected.get('content-security-policy'),
    );
    for (const name of [
      'x-content-type-options',
      'referrer-policy',
      'permissions-policy',
      'cross-origin-opener-policy',
    ]) {
      expect(headers[name], `${path} ${name}`).toBe(expected.get(name));
    }
    expect(await response.text(), path).toContain('File not found');
  }

  // App routes, including unknown nested ones that the app itself answers, keep the SPA fallback.
  for (const path of ['/library', '/library/some/deep/path']) {
    const response = await page.request.get(path);
    expect(response.status(), path).toBe(200);
    expect(await response.text(), path).toContain('src="/theme-init.js"');
  }

  // The 404 page renders under the enforced CSP without violations.
  const seen = await monitor(context, page);
  const response = await page.goto('/assets/index-doesnotexist.js');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { name: 'File not found' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open DataMind' })).toHaveAttribute('href', '/');
  expect(seen.violations).toEqual([]);
  await assertNoServerCspReports(page, baseURL);
});

test('the shell loads, and the engine reaches ready cold and warm, with zero CSP violations', async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  const seen = await monitor(context, page);
  const origin = new URL(baseURL ?? '').origin;

  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'Sections' });
  await expect(nav.getByRole('link')).toHaveText(SECTION_LABELS);

  // Cold: the service worker downloads the engine from jsDelivr, checks its SRI hash and caches it.
  await waitForEngineReady(page);
  const status = page.getByTestId('engine-status');
  await expect(status).toHaveText('Analysis engine: ready (DuckDB v1.4.3)');
  await expect(status).toHaveAttribute('data-engine-version', 'v1.4.3');
  await expect(status).toHaveAttribute('data-engine-source', 'service-worker');
  expect((await status.getAttribute('data-engine-extensions'))?.split(',')).toContain('parquet');
  await expect(page.getByRole('region', { name: 'Analysis engine in this browser' })).toContainText('Parquet support');
  const coldRequests = [...seen.requests];
  // The service worker's own CDN download is emitted to Playwright `context.on('request')` in Chromium (CDP);
  // Firefox Juggler does not emit Service Worker background fetches to page/context request listeners.
  if (browserName === 'chromium') {
    expect(coldRequests.filter((url) => url.startsWith(ENGINE_CDN_PREFIX))).toEqual([
      `${ENGINE_CDN_PREFIX}dist/duckdb-eh.wasm`,
    ]);
    const extensionRequests = coldRequests.filter((url) => url.includes('/duckdb-ext/'));
    expect(extensionRequests, 'parquet extension served from our own origin').toEqual([
      `${origin}/duckdb-ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm`,
    ]);
  }

  const loadTime = page.getByRole('region', { name: 'Analysis engine in this browser' }).getByText(/^\d+\.\d s$/);
  const coldTime = await loadTime.textContent();

  // Warm: the engine comes from the service worker's cache, so jsDelivr is not contacted again.
  seen.requests.length = 0;
  await page.reload();
  await waitForEngineReady(page);
  console.log(`[measure] engine load on ${origin}: cold ${coldTime}, warm ${await loadTime.textContent()}`);
  expect(seen.requests.filter((url) => url.startsWith(ENGINE_CDN_PREFIX))).toEqual([]);

  expect(seen.violations).toEqual([]);
  assertRequestsAllowed([...coldRequests, ...seen.requests], origin);
  await assertNoServerCspReports(page, baseURL);
});

test('recovers after a hard reload that bypasses the service worker', async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'CDP Page.reload({ ignoreCache }) is Chromium-only');
  const seen = await monitor(context, page);
  await page.goto('/');
  await waitForEngineReady(page);

  await page.addInitScript(() => {
    (window as unknown as { __dmControlledAtStart: boolean }).__dmControlledAtStart =
      navigator.serviceWorker.controller !== null;
  });
  // Page.reload with ignoreCache is Shift+F5: the new document starts without a controlling service worker.
  const cdp = await context.newCDPSession(page);
  const reloaded = page.waitForEvent('load');
  await cdp.send('Page.reload', { ignoreCache: true });
  await reloaded;
  const controlledAtStart = await page.evaluate(
    () => (window as unknown as { __dmControlledAtStart: boolean }).__dmControlledAtStart,
  );
  expect(controlledAtStart, 'the hard reload left the page uncontrolled, so the claim path is exercised').toBe(false);
  await waitForEngineReady(page);
  expect(await page.evaluate(() => navigator.serviceWorker.controller !== null)).toBe(true);

  expect(seen.violations).toEqual([]);
  await assertNoServerCspReports(page, baseURL);
});

test('sections that are not built yet say so and offer no controls', async ({ page, context, baseURL }) => {
  const seen = await monitor(context, page);
  await page.goto('/');
  const unbuiltLabels = SECTION_LABELS.filter((label) => label !== 'Overview' && label !== 'Data Library');
  for (const label of unbuiltLabels) {
    await page.getByRole('navigation', { name: 'Sections' }).getByRole('link', { name: label }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(label);
    await expect(page.getByRole('link', { name: label })).toHaveAttribute('aria-current', 'page');
    const main = page.getByRole('main');
    await expect(main.getByTestId('not-yet-available')).toContainText('Available in a later version.');
    await expect(main.getByRole('button')).toHaveCount(0);
    await expect(main.getByRole('textbox')).toHaveCount(0);
  }
  await page.goto('/no-such-page');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Page not found');
  expect(seen.violations).toEqual([]);
  await assertNoServerCspReports(page, baseURL);
});

test('the theme menu switches and remembers light and dark, with zero CSP violations', async ({
  page,
  context,
  baseURL,
}) => {
  const seen = await monitor(context, page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await expect(page.locator('html')).not.toHaveClass(/dark/);

  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/dark/);

  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'System' }).click();
  await expect(page.locator('html')).not.toHaveClass(/dark/);

  expect(seen.violations).toEqual([]);
  await assertNoServerCspReports(page, baseURL);
});

test('everything works with WebGPU unavailable @no-webgpu', async ({ page, context, baseURL }) => {
  // NFR-AI-001 seed: no deterministic feature may depend on WebGPU.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  const seen = await monitor(context, page);
  await page.goto('/');
  expect(await page.evaluate(() => (navigator as Navigator & { gpu?: unknown }).gpu)).toBeUndefined();
  await waitForEngineReady(page);
  await expect(page.getByRole('navigation', { name: 'Sections' }).getByRole('link')).toHaveText(SECTION_LABELS);
  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});

test('without service workers, the engine falls back to the direct CDN URL and says so (ADR-019)', async ({
  page,
  context,
  baseURL,
}) => {
  // Some private windows have no service workers. Hide the API before any app code runs.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'serviceWorker', { get: () => undefined, configurable: true });
  });
  const seen = await monitor(context, page);
  await page.goto('/');
  await waitForEngineReady(page);
  await expect(page.getByTestId('engine-status')).toHaveAttribute('data-engine-source', 'cdn-direct');
  await expect(page.getByRole('region', { name: 'Analysis engine in this browser' })).toContainText(
    'without an integrity check',
  );
  expect(seen.requests.filter((url) => url.startsWith(ENGINE_CDN_PREFIX))).toEqual([
    `${ENGINE_CDN_PREFIX}dist/duckdb-eh.wasm`,
  ]);
  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});

test('a tampered engine file from the CDN is refused by the integrity check (U14)', async ({
  page,
  context,
  browserName,
}) => {
  test.skip(browserName !== 'chromium', 'Playwright context.route intercepts Service Worker fetches only in Chromium');
  // Stand-in for a compromised CDN: answer the service worker's jsDelivr request with different bytes.
  let intercepted = 0;
  await context.route(`${ENGINE_CDN_PREFIX}**`, (route) => {
    intercepted += 1;
    return route.fulfill({
      status: 200,
      contentType: 'application/wasm',
      headers: { 'access-control-allow-origin': '*' },
      body: Buffer.from('these are not the pinned engine bytes'),
    });
  });
  await page.goto('/');
  const status = page.getByTestId('engine-status');
  await expect(status).toHaveAttribute('data-engine-state', 'failed', { timeout: 60_000 });
  await expect(status).toContainText('Downloading the analysis engine failed');
  await expect(status).toContainText('integrity check failed');
  expect(intercepted, 'the tampered response was actually served').toBeGreaterThan(0);
  expect(await page.evaluate(async () => (await caches.open('engine-v1')).keys().then((k) => k.length))).toBe(0);
});
