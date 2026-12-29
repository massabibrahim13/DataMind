// E2E tests for M1 Step 5: Overview v1, synthetic samples import, Sample data (synthetic) badges,
// real audit feed, reference row/cell checks, accessibility, and strict CSP.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import {
  assertNoServerCspReports,
  assertRequestsAllowed,
  clearServerCspReports,
  monitor,
  waitForEngineReady,
} from './support';

test.beforeEach(async ({ page, baseURL }) => {
  await clearServerCspReports(page, baseURL);
});

test('Overview v1 imports all 3 synthetic samples with Sample data badges, audit activity, and zero CSP/a11y issues', async ({
  page,
  context,
  baseURL,
}) => {
  const seen = await monitor(context, page);
  await page.goto('/');
  await waitForEngineReady(page);

  await expect(page.getByTestId('overview-dataset-count')).toHaveText('0');
  await expect(page.getByTestId('overview-audit-empty')).toBeVisible();
  await expect(page.getByTestId('overview-samples-grid')).toBeVisible();

  // Check Overview v1 accessibility in light & dark themes
  const a11yLight = await new AxeBuilder({ page }).analyze();
  expect(a11yLight.violations).toEqual([]);
  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.getByRole('menu')).toHaveCount(0);
  const a11yDark = await new AxeBuilder({ page }).analyze();
  expect(a11yDark.violations).toEqual([]);
  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'System' }).click();
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page.getByRole('menu')).toHaveCount(0);

  // Load all 3 synthetic samples (retail CSV = 1 ds, customers CSV = 1 ds, financials XLSX = 2 sheets sharing 1 Source)
  await page.getByTestId('load-sample-retail-sales').click();
  await expect(page.getByTestId('sample-load-notice')).toContainText('40 total rows');

  await page.getByTestId('load-sample-customers').click();
  await expect(page.getByTestId('sample-load-notice')).toContainText('30 total rows');

  await page.getByTestId('load-sample-financials-xlsx').click();
  await expect(page.getByTestId('sample-load-notice')).toContainText('30 total rows');

  // Overview shows updated count (4 datasets), recent datasets with Sample badge, and audit log events
  await expect(page.getByTestId('overview-dataset-count')).toHaveText('4');
  await expect(page.getByTestId('overview-recent-datasets')).toContainText('Sample data (synthetic)');
  await expect(page.getByTestId('overview-audit-list')).toContainText('import');

  // Navigate to Data Library -> every sample dataset has the "Sample data (synthetic)" badge
  await page.goto('/library');
  await waitForEngineReady(page);
  await expect(page.getByTestId('sample-data-badge')).toHaveCount(4);

  // Open customers synthetic detail view -> verify Sample badge & preserved leading-zero postal_code
  await page.getByRole('link', { name: 'customers synthetic' }).click();
  await expect(page).toHaveURL(/\/library\/ds_/);
  await expect(page.getByTestId('detail-sample-badge')).toHaveText('Sample data (synthetic)');
  await expect(page.getByTestId('dataset-data-grid')).toContainText('02139');

  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});
