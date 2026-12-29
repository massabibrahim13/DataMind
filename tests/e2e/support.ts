import { type BrowserContext, expect, type Page } from '@playwright/test';

/** Hosts the app may contact before any AI opt-in: its own origin and the pinned engine path on jsDelivr. */
export const ENGINE_CDN_PREFIX = 'https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/';

export const SECTION_LABELS = [
  'Overview',
  'Data Library',
  'Cleaning Studio',
  'Data Explorer',
  'Dashboards',
  'AI Advisor',
  'Reports',
  'Settings',
];

export interface Monitor {
  /** CSP violations seen by the page (securitypolicyviolation events) and in console output from page and workers. */
  readonly violations: string[];
  /** Every request URL the browser context made, including from workers and the service worker. */
  readonly requests: string[];
}

/**
 * Records CSP violations and requests for a page. Local runs also read the dist server's report-uri collector,
 * which catches violations raised inside workers and the service worker (see assertNoServerCspReports).
 */
export async function monitor(context: BrowserContext, page: Page): Promise<Monitor> {
  const violations: string[] = [];
  const requests: string[] = [];
  context.on('request', (request) => requests.push(request.url()));
  page.on('console', (message) => {
    const text = message.text();
    if (/Content Security Policy|Refused to (connect|load|execute|apply|create|compile)/i.test(text)) {
      violations.push(`console: ${text}`);
    }
  });
  page.on('pageerror', (error) => {
    if (/Content Security Policy/i.test(error.message)) violations.push(`pageerror: ${error.message}`);
  });
  await page.exposeFunction('__dmReportViolation', (text: string) => violations.push(`event: ${text}`));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (event) => {
      const report = (window as unknown as { __dmReportViolation: (t: string) => void }).__dmReportViolation;
      report(`${event.effectiveDirective} blocked ${event.blockedURI} (${event.sourceFile}:${event.lineNumber})`);
    });
  });
  return { violations, requests };
}

export function isLocalRun(baseURL: string | undefined): boolean {
  return baseURL?.startsWith('http://localhost') === true;
}

export async function clearServerCspReports(page: Page, baseURL: string | undefined): Promise<void> {
  if (!isLocalRun(baseURL)) return;
  await page.request.delete(`${baseURL}/__csp-reports`);
}

export async function assertNoServerCspReports(page: Page, baseURL: string | undefined): Promise<void> {
  if (!isLocalRun(baseURL)) return;
  const reports = await (await page.request.get(`${baseURL}/__csp-reports`)).json();
  expect(reports, 'CSP reports sent to the local server (page, workers and service worker)').toEqual([]);
}

/** Internal Edge browser-chrome WebUI URLs emitted by Edge's Downloads Hub when a user saves an export file. */
const BROWSER_DOWNLOAD_CHROME_PREFIXES = ['edge://downloads-hub/', 'edge://resources/', 'edge://fileicon/'] as const;

/** Every request must go to our origin or the pinned engine path. No model host is contacted without opt-in. */
export function assertRequestsAllowed(requests: readonly string[], origin: string): void {
  const disallowed = requests.filter(
    (url) =>
      !url.startsWith(`${origin}/`) &&
      !url.startsWith(ENGINE_CDN_PREFIX) &&
      !url.startsWith('data:') &&
      !BROWSER_DOWNLOAD_CHROME_PREFIXES.some((prefix) => url.startsWith(prefix)),
  );
  expect(disallowed, 'requests outside the allowed sources').toEqual([]);
}

export async function waitForEngineReady(page: Page): Promise<void> {
  const status = page.getByTestId('engine-status');
  await expect(status).toHaveAttribute('data-engine-state', /ready|failed/, { timeout: 200_000 });
  const state = await status.getAttribute('data-engine-state');
  expect(state, `engine status: ${await status.textContent()}`).toBe('ready');
}
