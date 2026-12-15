// S4: browser storage, persistence, OPFS throughput, Web Locks single-writer, restart survival.
// Query params: phase=write|verify|lock2|estimate  mb=256
import { done, fail, record, round, time } from './common.js';

const params = new URLSearchParams(location.search);
const phase = params.get('phase') ?? 'write';
const MB = Number(params.get('mb') ?? 256);

async function estimate(label) {
  const e = await navigator.storage.estimate();
  record(`storage.estimate.${label}`, {
    quotaGB: round(e.quota / 2 ** 30, 2),
    usageMB: round(e.usage / 2 ** 20, 1),
    usageDetails: e.usageDetails ?? null,
  });
}

function idbPut(value) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('m0-spike', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', 'readwrite');
      tx.objectStore('kv').put(value, 'marker');
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
  });
}

function idbGet() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('m0-spike', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const req = open.result.transaction('kv').objectStore('kv').get('marker');
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    };
  });
}

function worker(msg) {
  return new Promise((resolve) => {
    const w = new Worker(new URL('./opfs.worker.js', import.meta.url), { type: 'module' });
    w.onmessage = (e) => {
      w.terminate();
      resolve(e.data);
    };
    w.onerror = (e) => {
      w.terminate();
      resolve({ ok: false, error: String(e.message || e) });
    };
    w.postMessage(msg);
  });
}

async function writePhase() {
  record('api.support', {
    opfs: typeof navigator.storage?.getDirectory === 'function',
    persist: typeof navigator.storage?.persist === 'function',
    webLocks: typeof navigator.locks?.request === 'function',
    fileHandleMove: typeof globalThis.FileSystemFileHandle?.prototype?.move === 'function',
    createSyncAccessHandleInWorker: 'tested in worker',
    broadcastChannel: typeof BroadcastChannel === 'function',
    secureContext: isSecureContext,
  });
  await estimate('initial');
  record('persist.before', { persisted: await navigator.storage.persisted() });
  const granted = await time('persist.request', () => navigator.storage.persist(), (v) => ({ granted: v }));
  record('persist.after', { persisted: await navigator.storage.persisted(), granted });

  const root = await navigator.storage.getDirectory();
  const chunk = new Uint8Array(8 * 2 ** 20);
  for (let i = 0; i < chunk.length; i++) chunk[i] = i % 251;

  // Main-thread async write (createWritable).
  await time(`opfs.mainThread.createWritable.write${MB}MB`, async () => {
    const fh = await root.getFileHandle('bulk-main.bin', { create: true });
    const w = await fh.createWritable();
    for (let i = 0; i < MB / 8; i++) await w.write(chunk);
    await w.close();
  });
  await time(`opfs.mainThread.read${MB}MB`, async () => {
    const fh = await root.getFileHandle('bulk-main.bin');
    const f = await fh.getFile();
    const reader = f.stream().getReader();
    let n = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      n += value.byteLength;
    }
    return n;
  });
  // Worker sync access handle write/read.
  record(`opfs.worker.syncAccessHandle.${MB}MB`, await worker({ cmd: 'syncWriteRead', mb: MB }));

  // move() / rename for the tmp -> final commit protocol.
  try {
    const tmp = await root.getFileHandle('tmp-commit.bin', { create: true });
    const w = await tmp.createWritable();
    await w.write(new Uint8Array([1, 2, 3]));
    await w.close();
    if (typeof tmp.move === 'function') {
      await tmp.move('final-commit.bin');
      const moved = await root.getFileHandle('final-commit.bin');
      record('opfs.move', { supported: true, sizeAfterMove: (await moved.getFile()).size });
    } else {
      record('opfs.move', { supported: false });
    }
  } catch (e) {
    record('opfs.move', { supported: 'error', error: String(e) });
  }

  // Markers for restart survival.
  const marker = { writtenAt: new Date().toISOString(), random: crypto.randomUUID() };
  const fh = await root.getFileHandle('persist-marker.json', { create: true });
  const w = await fh.createWritable();
  await w.write(JSON.stringify(marker));
  await w.close();
  await idbPut(marker);
  record('markers.written', marker);
  await estimate('afterWrites');

  // Hold the single-writer lock until the runner opens a second tab.
  await new Promise((resolve) => {
    navigator.locks.request('datamind-writer', { ifAvailable: true }, async (lock) => {
      record('lock.tab1', { acquired: Boolean(lock) });
      window.__lockHeld = true;
      await new Promise((r) => {
        window.__releaseLock = r;
      });
      resolve();
    });
  });
  record('lock.tab1.released', {});
}

async function lock2Phase() {
  const got = await navigator.locks.request('datamind-writer', { ifAvailable: true }, async (lock) => Boolean(lock));
  const q = await navigator.locks.query();
  record('lock.tab2', { acquiredWhileTab1Holds: got, held: q.held.map((h) => h.name) });
}

async function verifyPhase() {
  const root = await navigator.storage.getDirectory();
  let fileMarker = null;
  try {
    fileMarker = JSON.parse(await (await (await root.getFileHandle('persist-marker.json')).getFile()).text());
  } catch (e) {
    fileMarker = { error: String(e) };
  }
  const idbMarker = await idbGet();
  record('restart.markers', {
    opfsMarker: fileMarker,
    idbMarker,
    match: Boolean(fileMarker?.random) && fileMarker?.random === idbMarker?.random,
  });
  record('persist.afterRestart', { persisted: await navigator.storage.persisted() });
  await estimate('afterRestart');
  // Clean up bulk test files.
  for (const name of ['bulk-main.bin', 'bulk-sync.bin', 'final-commit.bin', 'tmp-commit.bin']) {
    try {
      await root.removeEntry(name);
    } catch {
      /* ignore */
    }
  }
  await estimate('afterCleanup');
}

async function main() {
  if (phase === 'write') await writePhase();
  else if (phase === 'lock2') await lock2Phase();
  else if (phase === 'verify') await verifyPhase();
  else if (phase === 'estimate') await estimate('only');
}

main().then(done, fail);
