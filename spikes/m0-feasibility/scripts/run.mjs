// M0 experiment runner: launches the installed Edge/Chrome via Playwright (no browser download),
// serves the built harness with a candidate CSP, collects page results, CSP reports, network hosts,
// console errors and peak process memory. Writes results/<name>.json. Throwaway experiment code.
//
// Usage: node scripts/run.mjs <experiment> [--key=value ...]
//   webgpu | duckdb-csp | duckdb-cache | duckdb-full | excel | storage | webllm
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { startServer } from './serve.mjs';

process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = '1';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const RESULTS = join(ROOT, 'results');
mkdirSync(RESULTS, { recursive: true });

const [, , experiment, ...rest] = process.argv;
const args = Object.fromEntries(rest.map((a) => a.replace(/^--/, '').split('=')));
const bool = (v, d) => (v === undefined ? d : v === 'true');

function startMemwatch(match) {
  const out = join(tmpdir(), `memwatch-${match}-${Date.now()}.json`);
  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(ROOT, 'scripts', 'memwatch.ps1'), '-Match', match, '-Out', out], {
    stdio: 'ignore',
    windowsHide: true,
  });
  return {
    stop() {
      ps.kill();
      try {
        return JSON.parse(readFileSync(out, 'utf8'));
      } catch {
        return null;
      }
    },
  };
}

async function launch({ profile, channel = 'msedge', headless = true, fresh = true, profileRoot = join(ROOT, '.profiles') }) {
  const dir = join(profileRoot, profile);
  if (fresh && existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  // A reused profile must not restore tabs from a previous (possibly killed) run: a restored tab once
  // loaded a second model concurrently and caused a GPU device loss (M0 finding). Remove session data.
  for (const f of ['Sessions', 'Current Session', 'Current Tabs', 'Last Session', 'Last Tabs']) {
    rmSync(join(dir, 'Default', f), { recursive: true, force: true });
  }
  const ctx = await chromium.launchPersistentContext(dir, {
    channel,
    headless,
    viewport: { width: 1280, height: 900 },
    args: ['--hide-crash-restore-bubble', '--disable-session-crashed-bubble'],
  });
  // Keep exactly one blank page.
  const pages = ctx.pages();
  for (const p of pages.slice(1)) await p.close();
  if (pages[0]) await pages[0].goto('about:blank');
  const net = { hosts: {}, failed: [], redirects: [] };
  const consoleMsgs = [];
  ctx.on('request', (r) => {
    const u = new URL(r.url());
    if (u.protocol.startsWith('http')) net.hosts[u.host] = (net.hosts[u.host] ?? 0) + 1;
    const from = r.redirectedFrom();
    if (from) net.redirects.push({ from: from.url().slice(0, 140), to: r.url().slice(0, 140) });
  });
  ctx.on('requestfailed', (r) => net.failed.push({ url: r.url().slice(0, 160), error: r.failure()?.errorText }));
  ctx.on('page', (p) => p.on('console', (m) => ['error', 'warning'].includes(m.type()) && consoleMsgs.push({ type: m.type(), text: m.text().slice(0, 400) })));
  for (const p of ctx.pages()) p.on('console', (m) => ['error', 'warning'].includes(m.type()) && consoleMsgs.push({ type: m.type(), text: m.text().slice(0, 400) }));
  return { ctx, net, consoleMsgs, dir };
}

async function runPage(ctx, url, timeoutMs, { page: existing } = {}) {
  const page = existing ?? ctx.pages()[0] ?? (await ctx.newPage());
  const t0 = Date.now();
  await page.goto(url, { waitUntil: 'load' });
  let timedOut = false;
  try {
    await page.waitForFunction(() => window.__done === true, null, { timeout: timeoutMs, polling: 1000 });
  } catch {
    timedOut = true;
  }
  const results = await page.evaluate(() => window.__results).catch((e) => ({ evaluateError: String(e) }));
  return { page, results, timedOut, wallS: Math.round((Date.now() - t0) / 100) / 10 };
}

async function browserVersion(page) {
  return page.evaluate(async () => {
    const d = await navigator.userAgentData?.getHighEntropyValues?.(['fullVersionList', 'platformVersion']);
    return { ua: navigator.userAgent, brands: d?.fullVersionList?.map((b) => `${b.brand} ${b.version}`), platformVersion: d?.platformVersion };
  });
}

function save(name, data) {
  const file = join(RESULTS, `${name}.json`);
  writeFileSync(file, JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v), 2));
  const r = data.page?.results ?? data.results;
  console.log(`saved ${file}  timedOut=${data.page?.timedOut ?? data.timedOut} errors=${JSON.stringify(r?.errors ?? []).slice(0, 300)}`);
}

async function single({ name, path, profile, channel, headless, policy = 'strict', mode = 'enforce', extraConnect = [], timeoutMs = 600000, fresh = true, profileRoot }) {
  const server = await startServer({ policy, mode, extraConnect, port: Number(args.port ?? 4173) });
  const { ctx, net, consoleMsgs } = await launch({ profile, channel, headless, fresh, profileRoot });
  const mem = startMemwatch(profile);
  try {
    const page = await runPage(ctx, `${server.origin}${path}`, timeoutMs);
    const version = await browserVersion(page.page).catch(() => null);
    const out = { experiment: name, at: new Date().toISOString(), channel, headless, policy, cspMode: mode, csp: server.csp, browser: version, memory: mem.stop(), network: net, cspReports: server.reports, console: consoleMsgs, page };
    delete out.page.page;
    save(name, out);
    return out;
  } finally {
    mem.stop();
    await ctx.close();
    await server.close();
  }
}

const EXPERIMENTS = {
  async webgpu() {
    for (const channel of ['msedge', 'chrome']) {
      for (const headless of [true, false]) {
        await single({ name: `webgpu-${channel}-${headless ? 'headless' : 'headed'}`, path: '/webgpu.html', profile: `webgpu-${channel}`, channel, headless, timeoutMs: 60000 });
      }
    }
  },
  async 'duckdb-csp'() {
    // Which loading mode works under which policy (enforced), and what violations occur.
    for (const policy of ['strict', 'strict+blob-connect']) {
      for (const mode of ['direct', 'blob', 'sw']) {
        await single({ name: `duckdb-csp-${mode}-${policy.replace('+', '_')}`, path: `/duckdb.html?mode=${mode}&suite=load`, profile: `duckdb-csp-${mode}`, policy, headless: true, timeoutMs: 180000 });
      }
    }
  },
  async 'duckdb-cache'() {
    // Cold vs warm engine load in the same profile.
    const mode = args.mode ?? 'sw';
    const policy = args.policy ?? 'strict';
    await single({ name: `duckdb-cache-${mode}-cold`, path: `/duckdb.html?mode=${mode}&suite=load`, profile: `duckdb-cache-${mode}`, policy, headless: true });
    await single({ name: `duckdb-cache-${mode}-warm`, path: `/duckdb.html?mode=${mode}&suite=load`, profile: `duckdb-cache-${mode}`, policy, headless: true, fresh: false });
  },
  async 'duckdb-full'() {
    const mode = args.mode ?? 'sw';
    const sizes = args.sizes ?? '1000000,5000000';
    const csv = args.csv ?? 'retail_1m.csv,retail_5m.csv';
    await single({ name: `duckdb-full-${mode}`, path: `/duckdb.html?mode=${mode}&suite=full&sizes=${sizes}&csv=${csv}`, profile: 'duckdb-full', policy: args.policy ?? 'strict', headless: true, timeoutMs: 3600000 });
  },
  async excel() {
    await single({ name: 'excel-structure', path: '/excel.html?structure=structure.xlsx,structure.xls,structure_1904.xlsx', profile: 'excel-structure', headless: true, timeoutMs: 120000 });
    for (const f of (args.files ?? 'orders_50k.xlsx,orders_300k.xlsx,orders_600k.xlsx').split(',')) {
      await single({ name: `excel-${f.replace('.xlsx', '')}`, path: `/excel.html?files=${f}`, profile: `excel-${f.replace('.xlsx', '')}`, headless: true, timeoutMs: 1200000 });
    }
  },
  async storage() {
    const server = await startServer({ policy: 'strict' });
    const profile = 'storage';
    let { ctx, net, consoleMsgs } = await launch({ profile, headless: bool(args.headless, true) });
    const out = { experiment: 'storage', at: new Date().toISOString(), csp: server.csp, phases: {} };
    try {
      const page1 = ctx.pages()[0] ?? (await ctx.newPage());
      await page1.goto(`${server.origin}/storage.html?phase=write&mb=${args.mb ?? 256}`);
      await page1.waitForFunction(() => window.__lockHeld === true, null, { timeout: 300000 });
      const tab2 = await runPage(ctx, `${server.origin}/storage.html?phase=lock2`, 60000, { page: await ctx.newPage() });
      out.phases.lock2 = tab2.results;
      await page1.evaluate(() => window.__releaseLock());
      await page1.waitForFunction(() => window.__done === true, null, { timeout: 60000 });
      out.phases.write = await page1.evaluate(() => window.__results);
      out.browser = await browserVersion(page1);
      await ctx.close();
      // Restart the browser with the same profile and verify the markers survived.
      ({ ctx, net, consoleMsgs } = await launch({ profile, headless: bool(args.headless, true), fresh: false }));
      out.phases.verify = (await runPage(ctx, `${server.origin}/storage.html?phase=verify`, 120000)).results;
      await ctx.close();
      // Quota as seen from a profile on drive C: (where real users' Edge/Chrome profiles live).
      const cProfileRoot = join(tmpdir(), 'datamind-m0-profiles');
      ({ ctx } = await launch({ profile: 'storage-c-drive', headless: true, profileRoot: cProfileRoot }));
      out.phases.cDriveEstimate = (await runPage(ctx, `${server.origin}/storage.html?phase=estimate`, 60000)).results;
      await ctx.close();
      rmSync(join(cProfileRoot, 'storage-c-drive'), { recursive: true, force: true });
      out.network = net;
      out.console = consoleMsgs;
      out.cspReports = server.reports;
      save('storage', out);
    } finally {
      await server.close();
    }
  },
  async webllm() {
    const model = args.model ?? 'Qwen3.5-0.8B';
    const suite = args.suite ?? 'full';
    const extraConnect = (args.extraConnect ?? '').split(',').filter(Boolean);
    await single({
      name: `webllm-${model}-${suite}${args.tag ? `-${args.tag}` : ''}`,
      path: `/webllm.html?model=${model}&suite=${suite}&questions=${args.questions ?? 10}&schemas=${args.schemas ?? 'nolimits'}&prefillLong=${args.prefillLong ?? 'last'}`,
      profile: 'webllm',
      fresh: false, // keep the model cache between runs (cold vs warm loads are recorded separately)
      channel: args.channel ?? 'msedge',
      headless: bool(args.headless, false),
      policy: args.policy ?? 'strict',
      mode: args.mode ?? 'enforce',
      extraConnect,
      timeoutMs: Number(args.timeoutMin ?? 90) * 60000,
    });
  },
};

if (!EXPERIMENTS[experiment]) {
  console.error(`unknown experiment ${experiment}; one of ${Object.keys(EXPERIMENTS).join(', ')}`);
  process.exit(2);
}
await EXPERIMENTS[experiment]();
