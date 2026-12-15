// S4 worker: OPFS synchronous access handle throughput (the path DuckDB-WASM uses for file I/O).
self.onmessage = async (e) => {
  const { cmd, mb } = e.data;
  try {
    if (cmd !== 'syncWriteRead') throw new Error(`unknown cmd ${cmd}`);
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle('bulk-sync.bin', { create: true });
    const h = await fh.createSyncAccessHandle();
    const chunk = new Uint8Array(8 * 2 ** 20);
    for (let i = 0; i < chunk.length; i++) chunk[i] = i % 251;
    const t0 = performance.now();
    let at = 0;
    for (let i = 0; i < mb / 8; i++) at += h.write(chunk, { at });
    h.flush();
    const writeMs = performance.now() - t0;
    const t1 = performance.now();
    const buf = new Uint8Array(8 * 2 ** 20);
    let read = 0;
    for (let off = 0; off < at; off += buf.length) read += h.read(buf, { at: off });
    const readMs = performance.now() - t1;
    h.close();
    postMessage({ ok: true, bytes: at, writeMs: Math.round(writeMs), readMs: Math.round(readMs), writeMBps: Math.round(mb / (writeMs / 1000)), readMBps: Math.round(mb / (readMs / 1000)) });
  } catch (err) {
    postMessage({ ok: false, error: String(err?.stack || err) });
  }
};
