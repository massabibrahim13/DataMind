// Spike helper: report navigator.storage.estimate() quota per browser channel and mode,
// to tell a browser quota cap apart from a test-harness artefact.
import { chromium } from 'playwright';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startServer } from './serve.mjs';

const ROOT = new URL('..', import.meta.url).pathname.replace(/^\/([A-Z]:)/, '$1');
const server = await startServer({ port: 4180 });
const out = [];
for (const channel of ['msedge', 'chrome']) {
  for (const headless of [true, false]) {
    const dir = join(ROOT, '.profiles', `quota-${channel}-${headless ? 'hl' : 'hd'}`);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    const ctx = await chromium.launchPersistentContext(dir, { channel, headless });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto(`${server.origin}/index.html`);
    const est = await page.evaluate(async () => {
      const e = await navigator.storage.estimate();
      return { quotaGB: Math.round((e.quota / 2 ** 30) * 100) / 100, usage: e.usage, ua: navigator.userAgent };
    });
    out.push({ channel, headless, ...est });
    console.log(channel, headless ? 'headless' : 'headed', est.quotaGB, 'GB');
    await ctx.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
writeFileSync(join(ROOT, 'results', 'quota-check.json'), JSON.stringify({ at: new Date().toISOString(), out }, null, 2));
await server.close();
