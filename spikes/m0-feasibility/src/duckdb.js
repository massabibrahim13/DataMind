// S1: DuckDB-WASM loading, querying, Parquet/OPFS, CSV import path, rejects, Arrow types, checksum cost.
// Query params: mode=direct|blob|sw  suite=load|full  sizes=1000000,5000000  csv=retail_1m.csv,retail_5m.csv
import * as duckdb from '@duckdb/duckdb-wasm';
import ehWorkerUrl from '@duckdb/duckdb-wasm/dist/duckdb-browser-eh.worker.js?url';
import { createSHA256 } from 'hash-wasm';
import { done, fail, heap, log, p50, record, round, time, toHex } from './common.js';

const VERSION = '1.32.0';
const CDN_WASM = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${VERSION}/dist/duckdb-eh.wasm`;
const EXPECTED_SHA256_HEX = '4c221bfa59c11f24dbd750e70c90b9252eca6eec5633936e6a2ec766e55fd879';

const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'direct';
const suite = params.get('suite') ?? 'full';
const sizes = (params.get('sizes') ?? '').split(',').filter(Boolean).map(Number);
const csvFiles = (params.get('csv') ?? '').split(',').filter(Boolean);

async function resolveWasmUrl() {
  if (mode === 'direct') return CDN_WASM;
  if (mode === 'blob') {
    const bytes = await time('wasm.fetch', async () => new Uint8Array(await (await fetch(CDN_WASM)).arrayBuffer()), (b) => ({ bytes: b.byteLength }));
    const hex = await time('wasm.sha256', async () => toHex(await crypto.subtle.digest('SHA-256', bytes)));
    record('wasm.hashMatch', { ok: hex === EXPECTED_SHA256_HEX });
    if (hex !== EXPECTED_SHA256_HEX) throw new Error('DuckDB wasm hash mismatch');
    return URL.createObjectURL(new Blob([bytes], { type: 'application/wasm' }));
  }
  if (mode === 'sw') {
    await time('sw.register', async () => {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      }
    });
    return new URL('/engine/duckdb-eh.wasm', location.href).href;
  }
  throw new Error(`unknown mode ${mode}`);
}

async function swStats() {
  if (mode !== 'sw' || !navigator.serviceWorker.controller) return;
  const stats = await new Promise((resolve) => {
    navigator.serviceWorker.addEventListener('message', (e) => resolve(e.data), { once: true });
    navigator.serviceWorker.controller.postMessage({ type: 'stats' });
  });
  record('sw.stats', stats);
}

async function q(conn, sql) {
  return conn.query(sql);
}

async function scalar(conn, sql) {
  const t = await conn.query(sql);
  const row = t.get(0)?.toJSON() ?? {};
  return Object.values(row)[0];
}

async function memBytes(conn) {
  try {
    return Number(await scalar(conn, 'SELECT sum(memory_usage_bytes) FROM duckdb_memory()'));
  } catch {
    return null;
  }
}

async function opfsSize(name) {
  try {
    const root = await navigator.storage.getDirectory();
    const fh = await root.getFileHandle(name);
    return (await fh.getFile()).size;
  } catch {
    return null;
  }
}

async function bench(conn, name, sql, runs = 5) {
  const ms = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    await conn.query(sql);
    ms.push(performance.now() - t0);
  }
  record(name, { p50ms: round(p50(ms)), minMs: round(Math.min(...ms)), maxMs: round(Math.max(...ms)), runs });
}

const QUERIES = {
  groupByRegion: (src) => `SELECT region, sum(revenue) AS rev, sum(units) AS u, count(*) AS n FROM ${src} GROUP BY region`,
  monthlyTrend: (src) => `SELECT date_trunc('month', order_date) AS m, sum(revenue) AS rev FROM ${src} GROUP BY 1 ORDER BY 1`,
  distinctProducts: (src) => `SELECT count(DISTINCT product) FROM ${src}`,
  topProducts: (src) => `SELECT product, sum(revenue) AS rev FROM ${src} GROUP BY product ORDER BY rev DESC LIMIT 10`,
};

async function canonicalChecksum(conn, table, orderCol, cols) {
  // Canonical row serialization built in SQL (length-prefixed fields, explicit NULL marker,
  // unit separator between fields, record separator between rows), hashed incrementally in JS.
  const field = (c) => `CASE WHEN ${c} IS NULL THEN '\\N' ELSE length(${c}::VARCHAR)::VARCHAR || ':' || ${c}::VARCHAR END`;
  const sql = `SELECT ${cols.map(field).join(" || chr(31) || ")} AS line FROM ${table} ORDER BY ${orderCol}`;
  const hasher = await createSHA256();
  hasher.init();
  let rows = 0;
  const reader = await conn.send(sql);
  for await (const batch of reader) {
    const col = batch.getChildAt(0);
    let chunk = '';
    for (let i = 0; i < batch.numRows; i++) {
      chunk += `${col.get(i)}\u001e`;
      if (chunk.length > 1_000_000) {
        hasher.update(chunk);
        chunk = '';
      }
    }
    if (chunk) hasher.update(chunk);
    rows += batch.numRows;
  }
  return { rows, sha256: hasher.digest('hex') };
}

async function syntheticSuite(db, conn, n) {
  await time(`synthetic.generate.${n}`, () =>
    q(conn, `CREATE OR REPLACE TABLE t AS
      SELECT i AS id,
             'R' || (i % 50) AS region,
             'P' || (hash(i) % 1000) AS product,
             ((hash(i * 7) % 100000) / 100.0)::DECIMAL(18,2) AS revenue,
             (hash(i * 13) % 1000)::INTEGER AS units,
             DATE '2024-01-01' + (i % 730)::INTEGER AS order_date
      FROM range(${n}) r(i)`),
  );
  for (const [name, sql] of Object.entries(QUERIES)) await bench(conn, `synthetic.mem.${name}.${n}`, sql('t'));
  record(`synthetic.duckdbMemory.${n}`, { bytes: await memBytes(conn), ...heap() });

  // Parquet written directly to OPFS by DuckDB (opfs:// path, auto file handling).
  const pq = `synthetic_${n}.parquet`;
  try {
    await time(`synthetic.registerOpfsFile.${n}`, () => db.registerOPFSFileName(`opfs://${pq}`));
    await time(`synthetic.copyToOpfsParquet.${n}`, () => q(conn, `COPY t TO 'opfs://${pq}' (FORMAT parquet, COMPRESSION zstd)`));
    const sumMem = String(await scalar(conn, 'SELECT sum(revenue) FROM t'));
    const sumPq = String(await scalar(conn, `SELECT sum(revenue) FROM 'opfs://${pq}'`));
    record(`synthetic.opfsParquetRoundTrip.${n}`, { sumMatches: sumMem === sumPq, sumMem, sumPq });
    for (const [name, sql] of Object.entries(QUERIES)) await bench(conn, `synthetic.opfsParquet.${name}.${n}`, sql(`'opfs://${pq}'`));
  } catch (e) {
    record(`synthetic.opfsDirect.unsupported.${n}`, { error: String(e) });
  }

  // Alternative path: DuckDB virtual FS -> buffer -> OPFS via createWritable (main thread).
  try {
    await time(`synthetic.copyToBufferParquet.${n}`, () => q(conn, `COPY t TO 'buf_${n}.parquet' (FORMAT parquet, COMPRESSION zstd)`));
    const buf = await time(`synthetic.copyFileToBuffer.${n}`, () => db.copyFileToBuffer(`buf_${n}.parquet`), (b) => ({ bytes: b.byteLength }));
    await time(`synthetic.writeBufferToOpfs.${n}`, async () => {
      const root = await navigator.storage.getDirectory();
      const fh = await root.getFileHandle(`buf_${n}.parquet`, { create: true });
      const w = await fh.createWritable();
      await w.write(buf);
      await w.close();
    });
    await db.dropFile(`buf_${n}.parquet`);
  } catch (e) {
    record(`synthetic.bufferPath.error.${n}`, { error: String(e) });
  }

  // Canonical full-row SHA-256 (proposed dataset-version checksum) throughput.
  try {
    const r = await time(`synthetic.canonicalChecksum.${n}`, () =>
      canonicalChecksum(conn, 't', 'id', ['id', 'region', 'product', 'revenue', 'units', 'order_date']),
    );
    record(`synthetic.canonicalChecksum.result.${n}`, r);
    const again = await canonicalChecksum(conn, `'opfs://${pq}'`, 'id', ['id', 'region', 'product', 'revenue', 'units', 'order_date']);
    record(`synthetic.canonicalChecksum.parquetEqualsMemory.${n}`, { equal: again.sha256 === r.sha256 });
  } catch (e) {
    record(`synthetic.canonicalChecksum.error.${n}`, { error: String(e) });
  }
  try {
    await db.dropFile(`opfs://${pq}`);
  } catch (e) {
    record(`synthetic.dropOpfsFile.error.${n}`, { error: String(e) });
  }
  record(`synthetic.opfsParquetSize.${n}`, { bytes: await opfsSize(pq) });
  await q(conn, 'DROP TABLE IF EXISTS t');
}

async function csvImportSuite(db, conn, file) {
  const root = await navigator.storage.getDirectory();
  const origName = `orig_${file}`;
  const fh = await root.getFileHandle(origName, { create: true });
  // 1. Stream the "uploaded" file into OPFS (write-once original) while hashing it.
  const copied = await time(`csv.copyOriginalToOpfsWithSha256.${file}`, async () => {
    const res = await fetch(`/fixtures/csv/${file}`);
    if (!res.ok) throw new Error(`fixture ${file} HTTP ${res.status}`);
    const hasher = await createSHA256();
    hasher.init();
    const w = await fh.createWritable();
    const reader = res.body.getReader();
    let bytes = 0;
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      hasher.update(value);
      await w.write(value);
      bytes += value.byteLength;
    }
    await w.close();
    return { bytes, sha256: hasher.digest('hex') };
  }, (r) => r);
  record(`csv.originalBytes.${file}`, { mb: round(copied.bytes / 2 ** 20) });

  await db.registerFileHandle(origName, fh, duckdb.DuckDBDataProtocol.BROWSER_FSACCESS, true);
  // 2. Stage as text (no engine type inference), capturing malformed lines.
  await time(`csv.stageAllVarchar.${file}`, () =>
    q(conn, `CREATE OR REPLACE TABLE stage AS SELECT * FROM read_csv('${origName}', all_varchar=true, header=true, delim=',', quote='"', store_rejects=true)`),
  );
  record(`csv.stageRows.${file}`, { rows: Number(await scalar(conn, 'SELECT count(*) FROM stage')) });
  // 3. Does rowid preserve file order? (basis for _dm_row_id)
  record(`csv.rowidOrderMismatches.${file}`, {
    mismatches: Number(await scalar(conn, 'SELECT count(*) FROM stage WHERE rowid + 1 <> CAST(order_id AS BIGINT)')),
  });
  // 4. Typed projection with failure counting.
  await time(`csv.failureCount.${file}`, () =>
    q(conn, `SELECT count(*) FILTER (WHERE revenue IS NOT NULL AND TRY_CAST(revenue AS DECIMAL(18,2)) IS NULL) AS revenue_fail,
                    count(*) FILTER (WHERE order_date IS NOT NULL AND TRY_CAST(order_date AS DATE) IS NULL) AS date_fail
             FROM stage`),
  );
  await time(`csv.typedProjection.${file}`, () =>
    q(conn, `CREATE OR REPLACE TABLE typed AS
      SELECT rowid + 1 AS _dm_row_id, TRY_CAST(order_id AS BIGINT) AS order_id, TRY_CAST(order_date AS DATE) AS order_date,
             region, channel, category, product, TRY_CAST(units AS INTEGER) AS units,
             TRY_CAST(unit_price AS DECIMAL(18,2)) AS unit_price, TRY_CAST(revenue AS DECIMAL(18,2)) AS revenue,
             TRY_CAST(discount_pct AS DOUBLE) AS discount_pct, customer_id, TRY_CAST(returned AS BOOLEAN) AS returned
      FROM stage`),
  );
  await q(conn, 'DROP TABLE stage');
  record(`csv.duckdbMemoryAfterTyped.${file}`, { bytes: await memBytes(conn) });
  // 5. Materialize v1 as Parquet in OPFS.
  const pq = `v1_${file}.parquet`;
  await db.registerOPFSFileName(`opfs://${pq}`);
  await time(`csv.writeV1ParquetToOpfs.${file}`, () => q(conn, `COPY typed TO 'opfs://${pq}' (FORMAT parquet, COMPRESSION zstd)`));
  // 6. Query v1 from OPFS Parquet (the steady-state analytics path).
  for (const [name, sql] of Object.entries(QUERIES)) await bench(conn, `csv.v1.${name}.${file}`, sql(`'opfs://${pq}'`), 3);
  // 7. Canonical checksum of v1.
  await time(`csv.v1CanonicalChecksum.${file}`, () =>
    canonicalChecksum(conn, `'opfs://${pq}'`, '_dm_row_id', [
      '_dm_row_id', 'order_id', 'order_date', 'region', 'channel', 'category', 'product', 'units', 'unit_price', 'revenue', 'discount_pct', 'customer_id', 'returned',
    ]),
    (r) => r,
  );
  await q(conn, 'DROP TABLE typed');
  await db.dropFile(origName);
  await db.dropFile(`opfs://${pq}`);
  record(`csv.v1ParquetBytes.${file}`, { mb: round((await opfsSize(pq)) / 2 ** 20) });
}

async function rejectsAndTypes(db, conn) {
  const csv = 'a,b,c\n1,2,3\n4,5\n6,7,8\n9,10,11,12\n"x",y,z\n';
  await db.registerFileBuffer('ragged.csv', new TextEncoder().encode(csv));
  try {
    const t = await q(conn, "SELECT count(*) AS n FROM read_csv('ragged.csv', all_varchar=true, header=true, delim=',', store_rejects=true)");
    const rej = await q(conn, 'SELECT line, error_type, csv_line FROM reject_errors ORDER BY line');
    record('csv.storeRejects', {
      acceptedRows: Number(t.get(0).toJSON().n),
      rejects: rej.toArray().map((r) => r.toJSON()),
    });
  } catch (e) {
    record('csv.storeRejects.error', { error: String(e) });
  }
  // How do exact numeric and temporal types cross the Arrow boundary into JS?
  const t = await q(conn, `SELECT 9007199254740993::BIGINT AS big, 12345678901234.56::DECIMAL(18,2) AS dec18,
      123.45::DECIMAL(38,2) AS dec38, DATE '2026-03-01' AS d, TIMESTAMP '2026-03-01 12:34:56.789' AS ts, 0.1::DOUBLE AS dbl`);
  const row = t.get(0).toJSON();
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = { jsType: typeof v, tag: Object.prototype.toString.call(v), asString: String(v) };
  }
  record('arrow.jsTypes', { castBigIntToDouble: false, castDecimalToDouble: false, values: out, schema: t.schema.fields.map((f) => `${f.name}:${f.type}`) });
}

async function main() {
  record('env', { mode, suite, crossOriginIsolated: self.crossOriginIsolated, ...heap() });
  const wasmUrl = await resolveWasmUrl();
  const worker = new Worker(ehWorkerUrl);
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  await time('duckdb.instantiate', () => db.instantiate(wasmUrl));
  await time('duckdb.open', () =>
    db.open({ query: { castBigIntToDouble: false, castDecimalToDouble: false }, opfs: { fileHandling: 'auto' } }),
  );
  const conn = await db.connect();
  record('duckdb.version', { version: String(await scalar(conn, 'SELECT version()')), lib: VERSION });
  await time('duckdb.firstQuery', () => q(conn, 'SELECT 42'));
  // Parquet is NOT built into duckdb-wasm 1.32.0: it autoloads from extensions.duckdb.org.
  // ext=self serves the unmodified, signed extension from this origin instead (no third-party host).
  if ((params.get('ext') ?? 'self') === 'self') {
    await q(conn, `SET custom_extension_repository = '${location.origin}/duckdb-ext'`);
  }
  await time('duckdb.loadParquet', () => q(conn, 'LOAD parquet'));
  const exts = await q(conn, "SELECT extension_name, loaded, installed_from FROM duckdb_extensions() WHERE loaded");
  record('duckdb.loadedExtensions', { ext: params.get('ext') ?? 'self', loaded: exts.toArray().map((r) => r.toJSON()) });
  await swStats();
  if (suite === 'full') {
    await rejectsAndTypes(db, conn);
    for (const n of sizes) await syntheticSuite(db, conn, n);
    for (const f of csvFiles) await csvImportSuite(db, conn, f);
  }
  await conn.close();
  await db.terminate();
  log('finished');
}

main().then(done, fail);
