// Shared result recording for M0 experiments. Results are read by scripts/run.mjs via window.__results.
export const results = {
  page: location.pathname,
  params: Object.fromEntries(new URLSearchParams(location.search)),
  userAgent: navigator.userAgent,
  startedAt: new Date().toISOString(),
  steps: [],
  errors: [],
  cspViolations: [],
};
window.__results = results;
window.__done = false;

document.addEventListener('securitypolicyviolation', (e) => {
  results.cspViolations.push({
    directive: e.effectiveDirective,
    blocked: e.blockedURI,
    source: e.sourceFile,
    line: e.lineNumber,
    sample: e.sample,
    disposition: e.disposition,
  });
});

export const round = (x, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

export function p50(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

export function log(msg) {
  const el = document.getElementById('log');
  if (el) el.textContent += `${msg}\n`;
  console.log(msg);
}

export function record(name, data = {}) {
  results.steps.push({ name, ...data });
  log(`${name} ${JSON.stringify(data, (_k, v) => (typeof v === 'bigint' ? `${v}n` : v))}`);
}

export async function time(name, fn, extra) {
  const t0 = performance.now();
  try {
    const v = await fn();
    record(name, { ms: round(performance.now() - t0), ...(extra ? extra(v) : {}) });
    return v;
  } catch (e) {
    results.errors.push({ name, ms: round(performance.now() - t0), error: String(e?.stack || e) });
    log(`ERROR ${name}: ${e}`);
    throw e;
  }
}

export function done() {
  results.finishedAt = new Date().toISOString();
  window.__done = true;
  log('DONE');
}

export function fail(e) {
  results.errors.push({ name: 'fatal', error: String(e?.stack || e) });
  done();
}

export function heap() {
  // Chromium-only, main-thread JS heap. Workers are measured externally (scripts/memwatch.ps1).
  const m = performance.memory;
  return m ? { usedJSHeapMB: round(m.usedJSHeapSize / 2 ** 20), limitMB: round(m.jsHeapSizeLimit / 2 ** 20) } : {};
}

export const toHex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
