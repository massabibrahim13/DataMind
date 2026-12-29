import { defineConfig, devices } from '@playwright/test';

// DM_BASE_URL runs the suite against a deployment (Pages preview or production) instead of the local dist server.
const deployedUrl = process.env.DM_BASE_URL;
const localUrl = 'http://localhost:4173';

// Locally, use the installed Edge so no browser is downloaded (CLAUDE.md, Environment). CI uses Playwright's Chromium.
const channel = process.env.CI ? undefined : (process.env.DM_BROWSER_CHANNEL ?? 'msedge');

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 240_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: deployedUrl ?? localUrl,
    serviceWorkers: 'allow',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'chromium', use: { ...devices['Desktop Chrome'], ...(channel ? { channel } : {}) } },
    { name: 'firefox', use: { ...devices['Desktop Firefox'] } },
    ...(process.env.DM_ENABLE_WEBKIT === '1' ? [{ name: 'webkit', use: { ...devices['Desktop Safari'] } }] : []),
  ],
  ...(deployedUrl
    ? {}
    : {
        webServer: {
          command: 'node scripts/serve-dist.ts --report-csp',
          url: localUrl,
          reuseExistingServer: !process.env.CI,
          timeout: 30_000,
        },
      }),
});
