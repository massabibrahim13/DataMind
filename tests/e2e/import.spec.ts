// E2E tests for M1 Step 4: Import wizard, blocking decisions, sidecar inspection, virtualized grid,
// verify/replay, multi-sheet XLSX Condition 5 delete behavior, error recovery, CSP, and axe-core checks.
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import * as xlsx from 'xlsx';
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

function buildTwoSheetWorkbookBuffer(): Buffer {
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(
    wb,
    xlsx.utils.aoa_to_sheet([
      ['order_id', 'region', 'revenue'],
      [101, 'North', 250.5],
      [102, 'South', 140.25],
    ]),
    'Orders',
  );
  xlsx.utils.book_append_sheet(
    wb,
    xlsx.utils.aoa_to_sheet([
      ['currency', 'usd_rate'],
      ['EUR', 1.09],
      ['GBP', 1.27],
    ]),
    'Rates',
  );
  return Buffer.from(xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' }));
}

test('CSV import wizard, blocking decisions, sidecar log, verify/replay, persistence, delete, and axe-core under strict CSP', async ({
  page,
  context,
  baseURL,
}) => {
  const seen = await monitor(context, page);
  await page.goto('/library');
  await waitForEngineReady(page);

  await expect(page.getByTestId('library-empty-state')).toBeVisible();
  await expect(page.getByTestId('storage-footer-bytes')).toHaveText('0 B');

  const a11yLibraryEmpty = await new AxeBuilder({ page }).analyze();
  expect(a11yLibraryEmpty.violations).toEqual([]);

  await page.getByTestId('empty-import-button').click();
  await expect(page).toHaveURL(/\/library\/import/);

  // 1. Plain-English error rejection for empty and binary disguised files
  await page.getByTestId('import-file-input').setInputFiles({
    name: 'empty.csv',
    mimeType: 'text/csv',
    buffer: Buffer.alloc(0),
  });
  await expect(page.getByTestId('ingest-error-card')).toHaveAttribute('data-error-code', 'EMPTY_FILE');

  await page.getByTestId('import-file-input').setInputFiles({
    name: 'fake.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('%PDF-1.7\n'),
  });
  await expect(page.getByTestId('ingest-error-card')).toHaveAttribute('data-error-code', 'UNSUPPORTED_FORMAT');

  // 2. Valid CSV with ambiguous DD/MM vs MM/DD dates, bad numeric, and broken CSV row
  const csvLines = [
    'id;order_date;amount;note',
    '1;03/04/2024;10.50;ok',
    '2;04/05/2024;bad_num;fail',
    '3;BROKEN_SHORT_ROW',
    '4;05/06/2024;20.00;fine',
    '5;06/07/2024;30.00;ok',
    '6;07/08/2024;40.00;ok',
    '7;08/09/2024;50.00;ok',
    '8;09/10/2024;60.00;ok',
  ].join('\n');

  await page.getByTestId('import-file-input').setInputFiles({
    name: 'orders_ambig.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(csvLines, 'utf-8'),
  });

  await expect(page.getByTestId('import-step-2')).toBeVisible();
  const continueBtn = page.getByTestId('wizard-continue-step-3');
  await expect(page.getByTestId('decision-date_order:order_date')).toBeVisible();
  await expect(continueBtn).toBeDisabled();

  const a11yWizardStep2 = await new AxeBuilder({ page }).analyze();
  expect(a11yWizardStep2.violations).toEqual([]);

  // Resolve ambiguous date order explicitly as Day first (%d/%m/%Y)
  await page
    .getByTestId('decision-date_order:order_date')
    .getByLabel(/Day first/)
    .check();
  await expect(continueBtn).toBeEnabled();
  await continueBtn.click();

  await expect(page.getByTestId('import-step-3')).toBeVisible();
  await page.getByTestId('confirm-import-button').click();

  await expect(page).toHaveURL(/\/library\/ds_/);
  await expect(page.getByTestId('dataset-detail-view')).toBeVisible();

  // Data tab virtualized grid shows parsed DD/MM/YYYY date (2024-04-03) and NULL for bad_num
  await expect(page.getByTestId('dataset-data-grid')).toContainText('2024-04-03');
  await expect(page.getByTestId('dataset-data-grid')).toContainText('NULL');

  // Verify integrity via header button
  await page.getByTestId('verify-integrity-button').click();
  await expect(page.getByTestId('integrity-result-banner')).toContainText('Integrity verification passed');

  // Check Columns, Import settings, Versions & Integrity (sidecar + replay), and Activity tabs
  await page.getByRole('tab', { name: /Columns/ }).click();
  await expect(page.getByTestId('dataset-columns-table')).toContainText('order_date');

  await page.getByRole('tab', { name: /Import settings/ }).click();
  await expect(page.getByText('orders_ambig.csv')).toBeVisible();

  await page.getByRole('tab', { name: /Versions & Integrity/ }).click();
  await expect(page.getByTestId('sidecar-failures-table')).toContainText('bad_num');
  await expect(page.getByTestId('sidecar-failures-table')).toContainText('_row');
  await page.getByTestId('replay-spec-button').click();
  await expect(page.getByTestId('replay-result-banner')).toContainText('Deterministic replay passed');

  await page.getByRole('tab', { name: /Activity/ }).click();
  await expect(page.getByTestId('dataset-activity-table')).toContainText('replay');

  const a11yDetail = await new AxeBuilder({ page }).analyze();
  expect(a11yDetail.violations).toEqual([]);

  // Check dark theme accessibility on Dataset Detail as well, then reset to system
  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.getByRole('menu')).toHaveCount(0);
  const a11yDetailDark = await new AxeBuilder({ page }).analyze();
  expect(a11yDetailDark.violations).toEqual([]);
  await page.getByTestId('theme-menu').click();
  await page.getByRole('menuitemradio', { name: 'System' }).click();
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page.getByRole('menu')).toHaveCount(0);

  // Check persistence across full reload + updated sidebar storage footer
  await page.reload();
  await waitForEngineReady(page);
  await expect(page.getByTestId('dataset-detail-view')).toBeVisible();
  await expect(page.getByTestId('storage-footer-bytes')).not.toHaveText('0 B');

  // Delete dataset -> returns cleanly to empty Data Library & clears Source
  await page.getByTestId('detail-delete-button').click();
  await expect(page.getByTestId('delete-source-impact')).toContainText('also be removed cleanly');
  await page.getByTestId('confirm-delete-dataset').click();

  await expect(page).toHaveURL(/\/library$/);
  await expect(page.getByTestId('library-empty-state')).toBeVisible();
  await expect(page.getByTestId('storage-footer-bytes')).toHaveText('0 B');

  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});

test('Excel multi-sheet import shares one Source and retains it until final referencing dataset is deleted (Condition 5)', async ({
  page,
  context,
  baseURL,
}) => {
  const seen = await monitor(context, page);
  const workbookBuf = buildTwoSheetWorkbookBuffer();

  await page.goto('/library/import');
  await waitForEngineReady(page);

  await page.getByTestId('import-file-input').setInputFiles({
    name: 'multi_finance.xlsx',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    buffer: workbookBuf,
  });

  await expect(page.getByTestId('import-step-2')).toBeVisible();
  await expect(page.getByTestId('decision-sheet_selection')).toBeVisible();
  await page
    .getByTestId('decision-sheet_selection')
    .getByLabel(/Orders/)
    .check();
  await page.getByTestId('wizard-continue-step-3').click();
  await page.getByTestId('confirm-import-button').click();
  await expect(page).toHaveURL(/\/library\/ds_/);

  // Import second sheet from the same already-stored workbook without re-uploading!
  await page.getByRole('link', { name: 'Import another sheet' }).click();
  await expect(page).toHaveURL(/\/library\/import\?sourceId=/);
  await expect(page.getByTestId('import-step-2')).toBeVisible();

  await page.getByTestId('sheet-select').selectOption('Rates');
  await page.getByTestId('wizard-continue-step-3').click();
  await page.getByTestId('confirm-import-button').click();
  await expect(page).toHaveURL(/\/library\/ds_/);

  // Go to Data Library list -> delete first sheet -> verify dialog says source will be kept!
  await page.goto('/library');
  await waitForEngineReady(page);
  await expect(page.getByText(/Shares workbook with 1 other sheet/)).toHaveCount(2);

  await page.getByRole('button', { name: /^Delete multi finance - Orders/i }).click();
  await expect(page.getByTestId('delete-source-impact')).toContainText('will be kept');
  await page.getByTestId('confirm-delete-dataset').click();

  // Delete remaining sheet -> dialog now says original file will be removed
  await page.getByRole('button', { name: /^Delete multi finance - Rates/i }).click();
  await expect(page.getByTestId('delete-source-impact')).toContainText('will also be removed cleanly');
  await page.getByTestId('confirm-delete-dataset').click();

  await expect(page.getByTestId('library-empty-state')).toBeVisible();

  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});
