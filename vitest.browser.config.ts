import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

const channel = process.env.CI ? undefined : (process.env.DM_BROWSER_CHANNEL ?? 'msedge');

export default defineConfig({
  publicDir: 'public',
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  test: {
    include: ['tests/browser/**/*.test.ts'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    browser: {
      enabled: true,
      headless: true,
      provider: playwright({
        launchOptions: channel ? { channel } : {},
      }),
      instances: [{ browser: 'chromium' }],
    },
  },
});
