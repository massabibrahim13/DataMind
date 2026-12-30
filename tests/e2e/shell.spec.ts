// Shell design-system and responsive E2E checks (UI_UX_SPEC §2, §7, §9, §11; DECISIONS ADR-026).
import { expect, test } from '@playwright/test';
import {
  assertNoServerCspReports,
  assertRequestsAllowed,
  clearServerCspReports,
  monitor,
  SECTION_LABELS,
  waitForEngineReady,
} from './support';

test.beforeEach(async ({ page, baseURL }) => {
  await clearServerCspReports(page, baseURL);
});

test('responsive shell, sidebar collapse, mobile drawer, keyboard focus and Overview layout work across breakpoints and themes', async ({
  page,
  context,
  baseURL,
  browserName,
}) => {
  const seen = await monitor(context, page);
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await waitForEngineReady(page);

  // Fresh-load keyboard Tab order reaches skip link then Theme button with solid 2 px outline (ADR-026).
  // WebKit skips <a> elements on plain Tab on Windows/macOS (without Full Keyboard Access), while Linux
  // WebKitGTK in CI includes <a> in Tab order. On WebKit, accept either 1 Tab (theme button) or 2 Tabs
  // (skip link -> theme button), verify the 2 px solid focus outline, and verify skip link activation.
  const skipLink = page.locator('a[href="#main"]');
  const themeBtn = page.getByTestId('theme-menu');
  if (browserName === 'webkit') {
    await page.keyboard.press('Tab');
    if (await skipLink.evaluate((el) => document.activeElement === el)) {
      await page.keyboard.press('Tab');
    }
    await expect(themeBtn).toBeFocused();
    const outline = await themeBtn.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { style: cs.outlineStyle, width: cs.outlineWidth };
    });
    expect(outline).toEqual({ style: 'solid', width: '2px' });

    await skipLink.focus();
    await expect(skipLink).toBeFocused();
    await expect(skipLink).toBeVisible();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/#main$/);
    await expect(page.locator('#main')).toBeFocused();
  } else {
    await page.keyboard.press('Tab'); // skip link
    await expect(skipLink).toBeFocused();
    await page.keyboard.press('Tab'); // theme menu button
    await expect(themeBtn).toBeFocused();
    const outline = await themeBtn.evaluate((el) => {
      const cs = getComputedStyle(el);
      return { style: cs.outlineStyle, width: cs.outlineWidth };
    });
    expect(outline).toEqual({ style: 'solid', width: '2px' });
  }

  // Header context bar does not repeat "Overview" over <h1>Overview</h1>.
  await expect(page.locator('[data-sidebar-collapsed] > header')).not.toContainText('Overview');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Overview');
  await expect(page.getByRole('region', { name: 'Device and storage readiness' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Sections in v0.1' })).toBeVisible();

  // "SHA-256" does not wrap across lines at 1440 px or 1024 px.
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const shaRects = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const idx = node.textContent?.indexOf('SHA-256') ?? -1;
        if (idx !== -1) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + 7);
          return range.getClientRects().length;
        }
        node = walker.nextNode();
      }
      return 0;
    });
    expect(shaRects, `SHA-256 rect count at ${width}px`).toBe(1);
  }

  // Desktop sidebar toggles via button and '[' shortcut, and remembers collapsed state across reload.
  await page.setViewportSize({ width: 1440, height: 900 });
  const shell = page.locator('[data-sidebar-collapsed]');
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'false');
  await page.getByTestId('sidebar-toggle').click();
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'true');
  await expect(page.locator('aside')).toHaveCSS('width', '56px');

  await page.reload();
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'true');
  await page.keyboard.press('[');
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'false');
  await expect(page.locator('aside')).toHaveCSS('width', '232px');

  // 768 px defaults to collapsed sidebar (56 px) per UI_UX_SPEC §9.
  await page.setViewportSize({ width: 768, height: 1024 });
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'true');
  await expect(page.locator('aside')).toHaveCSS('width', '56px');

  // 375 px switches to mobile drawer with zero horizontal overflow and restores focus on Escape.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(shell).toHaveAttribute('data-sidebar-collapsed', 'drawer');
  const menuBtn = page.getByTestId('mobile-nav-button');
  await expect(menuBtn).toBeVisible();
  await menuBtn.click();
  const drawer = page.locator('#mobile-nav-drawer');
  await expect(drawer.getByRole('navigation', { name: 'Sections' }).getByRole('link')).toHaveText(SECTION_LABELS);
  await page.keyboard.press('Escape');
  await expect(drawer).toHaveCount(0);
  await expect(menuBtn).toBeFocused();

  // Check zero horizontal overflow across all four breakpoints in both light and dark themes.
  for (const theme of ['light', 'dark'] as const) {
    await page.getByTestId('theme-menu').click();
    await page.getByRole('menuitemradio', { name: theme === 'light' ? 'Light' : 'Dark' }).click();
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 1024, height: 768 },
      { width: 768, height: 1024 },
      { width: 375, height: 812 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(() => {
        const main = document.querySelector('main');
        return {
          doc: document.documentElement.scrollWidth - window.innerWidth,
          main: main ? main.scrollWidth - main.clientWidth : 0,
        };
      });
      expect(overflow, `${theme} ${vp.width}px overflow`).toEqual({ doc: 0, main: 0 });
    }
  }

  expect(seen.violations).toEqual([]);
  assertRequestsAllowed(seen.requests, new URL(baseURL ?? '').origin);
  await assertNoServerCspReports(page, baseURL);
});
