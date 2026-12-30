// M2 End-to-end Quality Profiling suite:
// - Imports quality_comprehensive.csv and quality_clean_baseline.csv under strict enforced CSP
// - Verifies Quality tab factual summary (no arbitrary quality score), issue expansion, row jump to Data tab,
//   column inspector SVG histogram + "View as table" toggle, custom composite key check, asOfDate rerun,
//   report history selector, JSON/CSV/Markdown/HTML downloads, persistence across reload,
//   Cleaning Studio remains NotYetAvailable, zero CSP violations, and axe-core clean in light & dark themes.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import {
  assertNoServerCspReports,
  assertRequestsAllowed,
  clearServerCspReports,
  monitor,
  waitForEngineReady,
} from './support';

const FIXTURES_DIR = join(process.cwd(), 'tests', 'fixtures', 'data', 'quality');

test.beforeEach(async ({ page, baseURL }) => {
  await clearServerCspReports(page, baseURL);
});

async function importCsvViaWizard(page: Page, filePath: string) {
  await page.goto('/library/import');
  await waitForEngineReady(page);
  await page.getByTestId('import-file-input').setInputFiles(filePath);
  await expect(page.getByTestId('import-step-2')).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('wizard-continue-step-3').click();
  await expect(page.getByTestId('import-step-3')).toBeVisible();
  await page.getByTestId('confirm-import-button').click();
  await page.waitForURL(/\/library\/ds_/, { timeout: 45_000 });
  await expect(page.getByTestId('dataset-detail-view')).toBeVisible();
}

async function readDownloadText(download: import('@playwright/test').Download): Promise<string> {
  const stream = await download.createReadStream();
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

test('M2 Quality Profiling workflow: detectors, row jump, custom composite key, exports, persistence, clean baseline, and a11y/CSP', async ({
  page,
  context,
  baseURL,
}) => {
  test.setTimeout(300_000);
  const seen = await monitor(context, page);

  // 1. Import comprehensive quality fixture and inspect Quality tab
  await importCsvViaWizard(page, join(FIXTURES_DIR, 'quality_comprehensive.csv'));
  await page.getByTestId('tab-quality').click();
  await expect(page.getByTestId('quality-summary-strip')).toBeVisible({ timeout: 45_000 });

  // Factual counts rendered; key detectors present
  await expect(page.getByTestId('quality-issue-exact_duplicate_rows')).toBeVisible();
  await expect(page.getByTestId('quality-issue-identifier_duplicates').filter({ hasText: 'order_id' })).toBeVisible();
  await expect(
    page.getByTestId('quality-issue-identifier_duplicates').filter({ hasText: 'tracking_token' }),
  ).toBeVisible();
  await expect(page.getByTestId('quality-issue-category_variants').first()).toBeVisible();
  await expect(page.getByTestId('quality-issue-numeric_outliers').first()).toBeVisible();
  await expect(page.getByTestId('quality-issue-implausible_or_future_dates').first()).toBeVisible();
  await expect(page.getByTestId('quality-issue-likely_identifier').first()).toBeVisible();

  // Outliers must be labelled Anomaly indicator, never Error
  await expect(page.getByTestId('quality-issue-numeric_outliers').first()).toContainText('Anomaly indicator');

  // 2. Expand exact duplicate issue and jump directly to an example row in Data tab
  await page.getByTestId('quality-issue-exact_duplicate_rows').locator('button').first().click();
  await page.getByTestId('inspect-row-exact_duplicate_rows-0').click();
  await expect(page.getByTestId('dataset-data-grid')).toBeVisible();
  await expect(page.locator('[data-highlighted="true"]').first()).toBeVisible({ timeout: 10_000 });

  // 3. Return to Quality tab, open Column Inspector on numeric `amount` and toggle histogram "View as table"
  await page.getByTestId('tab-quality').click();
  await page.getByTestId('quality-col-row-amount').click();
  await expect(page.getByTestId('quality-column-inspector')).toBeVisible();
  await expect(page.getByTestId('quality-column-inspector').locator('svg[role="img"]')).toBeVisible();
  await page.getByTestId('hist-toggle-amount').click();
  await expect(page.getByTestId('quality-column-inspector')).toContainText('View as chart');

  // 4. Configure explicit asOfDate + custom composite key check and rerun profile
  await page.getByTestId('quality-options-toggle').click();
  await page.getByTestId('quality-as-of-input').fill('2031-01-01');
  const optionsPanel = page.getByTestId('quality-options-panel');
  await optionsPanel.getByLabel('region').check();
  await optionsPanel.getByLabel('const_status').check();
  await page.getByTestId('add-key-check-button').click();
  await page.getByTestId('apply-quality-options-button').click();

  await expect(page.getByTestId('quality-as-of-badge')).toContainText('2031-01-01', { timeout: 30_000 });
  await expect(page.getByTestId('quality-issue-user_key_duplicates')).toBeVisible();
  await expect(page.getByTestId('quality-history-select')).toBeVisible();

  // 5. Inspect EvidenceRecord
  await page.getByTestId('toggle-evidence-button').click();
  await expect(page.getByTestId('quality-evidence-panel')).toBeVisible();
  await expect(page.getByTestId('quality-evidence-panel')).toContainText('datamind_dataset_quality_profile');

  // 6. Export JSON, CSV, Markdown, and HTML reports and verify contents.
  // Regression check: trigger immediate reopen inside the former 100 ms exit-animation window to ensure
  // closing DismissableLayer does not swallow consecutive DropdownMenuTrigger clicks.
  for (const [testId, check] of [
    [
      'export-quality-json',
      (txt: string) => {
        const parsed = JSON.parse(txt);
        expect(parsed.report.asOfDate).toBe('2031-01-01');
        expect(parsed.evidence.kind).toBe('quality');
        expect(txt).not.toContain('\u2014');
      },
    ],
    [
      'export-quality-csv',
      (txt: string) => {
        expect(txt).toContain('as_of_date,2031-01-01');
        expect(txt).toContain('exact_duplicate_rows');
        expect(txt).not.toContain('\u2014');
      },
    ],
    [
      'export-quality-md',
      (txt: string) => {
        expect(txt).toContain('# Data Quality Report:');
        expect(txt).toContain('2031-01-01');
        expect(txt).not.toContain('\u2014');
      },
    ],
    [
      'export-quality-html',
      (txt: string) => {
        expect(txt).toContain('<!doctype html>');
        expect(txt).not.toContain('<script');
        expect(txt).toContain('2031-01-01');
        expect(txt).not.toContain('\u2014');
      },
    ],
  ] as const) {
    const trigger = page.getByTestId('quality-export-trigger');
    await trigger.click();
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId(testId).click()]);
    const text = await readDownloadText(download);
    check(text);
  }

  // Direct mouse reopen immediately after item selection (inside Radix's former 100 ms animate-out window)
  const triggerBox = await page.getByTestId('quality-export-trigger').boundingBox();
  expect(triggerBox).not.toBeNull();
  await page.getByTestId('quality-export-trigger').click();
  await page.getByTestId('export-quality-json').click({ force: true });
  await page.mouse.click(
    (triggerBox?.x ?? 0) + (triggerBox?.width ?? 0) / 2,
    (triggerBox?.y ?? 0) + (triggerBox?.height ?? 0) / 2,
  );
  await expect(page.getByTestId('quality-export-trigger')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByTestId('export-quality-csv')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('quality-export-trigger')).toHaveAttribute('aria-expanded', 'false');

  // 7. Persistence across page reload
  await page.reload();
  await waitForEngineReady(page);
  await page.getByTestId('tab-quality').click();
  await expect(page.getByTestId('quality-as-of-badge')).toContainText('2031-01-01');

  // 8. Accessibility checks in Light and Dark themes + responsive horizontal-overflow check on Quality tab
  const axeLight = await new AxeBuilder({ page }).analyze();
  expect(axeLight.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  for (const width of [1440, 768, 375]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `Horizontal overflow at ${width}px on Quality tab`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.getByRole('button', { name: /theme/i }).click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await expect(page.locator('[role="menu"]')).toHaveCount(0);

  const axeDark = await new AxeBuilder({ page }).analyze();
  expect(axeDark.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

  // Switch back to Light for clean baseline check
  await page.getByRole('button', { name: /theme/i }).click();
  await page.getByRole('menuitemradio', { name: 'Light' }).click();
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);

  // 9. Dedicated clean baseline fixture triggers zero quality issues
  await importCsvViaWizard(page, join(FIXTURES_DIR, 'quality_clean_baseline.csv'));
  await page.getByTestId('tab-quality').click();
  await expect(page.getByTestId('quality-zero-issues')).toBeVisible({ timeout: 30_000 });

  // 10. Cleaning Studio remains honestly unavailable until M3 (no fake controls)
  await page.goto('/cleaning');
  await expect(page.getByRole('heading', { name: 'Cleaning Studio' })).toBeVisible();
  await expect(page.getByTestId('not-yet-available')).toContainText('Available in a later version.');
  await expect(page.getByTestId('not-yet-available').getByRole('button')).toHaveCount(0);

  // Verify zero CSP violations, zero disallowed network requests, zero canary leaks, and zero server CSP reports
  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  for (const canary of ['ORD-01', 'TK-9001', 'BAD_NUM', 'REC-001']) {
    expect(
      seen.requests.some((u) => u.includes(canary)),
      `Canary "${canary}" leaked in request URL`,
    ).toBe(false);
  }
  await assertNoServerCspReports(page, baseURL);

  // Verify fixture file was untouched on disk
  expect(readFileSync(join(FIXTURES_DIR, 'quality_clean_baseline.csv'), 'utf8')).toContain('REC-001');
});
