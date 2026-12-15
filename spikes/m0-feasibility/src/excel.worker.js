// S3 worker: SheetJS parsing inside a Web Worker (as planned for the product).
import * as XLSX from 'xlsx';

function cellInfo(ws, addr) {
  const c = ws[addr];
  return c ? { addr, t: c.t, v: c.v, w: c.w, z: c.z, f: c.f } : { addr, missing: true };
}

self.onmessage = async (e) => {
  const { cmd, url } = e.data;
  try {
    const t0 = performance.now();
    const buf = await (await fetch(url)).arrayBuffer();
    const fetchMs = performance.now() - t0;

    if (cmd === 'preview') {
      const t1 = performance.now();
      const wb = XLSX.read(buf, { type: 'array', dense: true, sheetRows: 1000, cellNF: true, bookVBA: false });
      const parseMs = performance.now() - t1;
      postMessage({ ok: true, cmd, bytes: buf.byteLength, fetchMs, parseMs, sheets: wb.SheetNames.length, ref: wb.Sheets[wb.SheetNames[0]]['!ref'] });
      return;
    }

    if (cmd === 'parse') {
      const t1 = performance.now();
      const wb = XLSX.read(buf, { type: 'array', dense: true, cellNF: true, bookVBA: false, cellDates: false });
      const parseMs = performance.now() - t1;
      const ws = wb.Sheets[wb.SheetNames[0]];
      const t2 = performance.now();
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
      const toArraysMs = performance.now() - t2;
      let cells = 0;
      for (const r of aoa) cells += r.length;
      postMessage({ ok: true, cmd, bytes: buf.byteLength, fetchMs, parseMs, toArraysMs, rows: aoa.length, cells, ref: ws['!ref'] });
      return;
    }

    if (cmd === 'structure') {
      const wb = XLSX.read(buf, { type: 'array', cellNF: true, cellStyles: true, cellFormula: true, bookVBA: false });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const hiddenRows = (ws['!rows'] || []).map((r, i) => (r && r.hidden ? i + 1 : null)).filter(Boolean);
      const hiddenCols = (ws['!cols'] || []).map((c, i) => (c && c.hidden ? XLSX.utils.encode_col(i) : null)).filter(Boolean);
      postMessage({
        ok: true,
        cmd,
        sheetNames: wb.SheetNames,
        date1904: Boolean(wb.Workbook?.WBProps?.date1904),
        merges: (ws['!merges'] || []).map((m) => XLSX.utils.encode_range(m)),
        hiddenRows,
        hiddenCols,
        ref: ws['!ref'],
        cells: ['A1', 'A2', 'D2', 'A3', 'B3', 'A4', 'B4', 'C4', 'D4', 'E4', 'F4', 'G4', 'H4', 'A5', 'G5', 'H5'].map((a) => cellInfo(ws, a)),
        hasVBA: Boolean(wb.vbaraw),
      });
      return;
    }
    throw new Error(`unknown cmd ${cmd}`);
  } catch (err) {
    postMessage({ ok: false, cmd, error: String(err?.stack || err) });
  }
};
