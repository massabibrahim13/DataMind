// S3: Excel ingestion performance and structure fidelity (SheetJS CE 0.20.3 in a worker).
// Query params: files=a.xlsx,b.xlsx  structure=structure.xlsx,structure.xls,structure_1904.xlsx
import { done, fail, record, round } from './common.js';

const params = new URLSearchParams(location.search);
const files = (params.get('files') ?? '').split(',').filter(Boolean);
const structure = (params.get('structure') ?? '').split(',').filter(Boolean);

function runInWorker(msg) {
  return new Promise((resolve) => {
    const w = new Worker(new URL('./excel.worker.js', import.meta.url), { type: 'module' });
    const t0 = performance.now();
    w.onmessage = (e) => {
      w.terminate();
      resolve({ ...e.data, wallMs: round(performance.now() - t0) });
    };
    w.onerror = (e) => {
      w.terminate();
      resolve({ ok: false, error: String(e.message || e), wallMs: round(performance.now() - t0) });
    };
    w.postMessage(msg);
  });
}

async function main() {
  for (const f of structure) {
    record(`excel.structure.${f}`, await runInWorker({ cmd: 'structure', url: `/fixtures/excel/${f}` }));
  }
  for (const f of files) {
    const url = `/fixtures/excel/${f}`;
    const preview = await runInWorker({ cmd: 'preview', url });
    record(`excel.preview1000rows.${f}`, { ...preview, parseMs: round(preview.parseMs ?? -1) });
    // Signal the runner so it can attribute the memory peak to this file.
    window.__phase = `parse:${f}`;
    const full = await runInWorker({ cmd: 'parse', url });
    record(`excel.fullParse.${f}`, {
      ...full,
      parseMs: round(full.parseMs ?? -1),
      toArraysMs: round(full.toArraysMs ?? -1),
      mb: round((full.bytes ?? 0) / 2 ** 20),
    });
    window.__phase = `done:${f}`;
    await new Promise((r) => setTimeout(r, 1500));
  }
}

main().then(done, fail);
