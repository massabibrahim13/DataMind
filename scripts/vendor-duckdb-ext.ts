// Vendors the signed DuckDB parquet extension into public/duckdb-ext/ for same-origin loading (ADR-020).
// Runs before every build. The file is checked against a pinned SHA-256: any mismatch fails the build.
// DuckDB still verifies the extension's own signature at load time (allowUnsignedExtensions: false).
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DUCKDB_VERSION = 'v1.4.3';
const PLATFORM = 'wasm_eh';
const NAME = 'parquet.duckdb_extension.wasm';
const SOURCE = `https://extensions.duckdb.org/${DUCKDB_VERSION}/${PLATFORM}/${NAME}`;
const EXPECTED_SHA256 = '22765c8f7dc741cda2b571a66ac7bb355295d7d69a6c37e5315b265672984f55';
const EXPECTED_BYTES = 3_045_039;

const root = fileURLToPath(new URL('..', import.meta.url));
const target = join(root, 'public', 'duckdb-ext', DUCKDB_VERSION, PLATFORM, NAME);

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

async function existingIsValid(): Promise<boolean> {
  try {
    return sha256(await readFile(target)) === EXPECTED_SHA256;
  } catch {
    return false;
  }
}

if (await existingIsValid()) {
  console.log(`[vendor-duckdb-ext] ${NAME} ${DUCKDB_VERSION}: present, SHA-256 verified`);
} else {
  console.log(`[vendor-duckdb-ext] downloading ${SOURCE}`);
  const response = await fetch(SOURCE, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) {
    console.error(`[vendor-duckdb-ext] FAILED: HTTP ${response.status} from ${SOURCE}`);
    process.exit(1);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = sha256(bytes);
  if (actual !== EXPECTED_SHA256 || bytes.length !== EXPECTED_BYTES) {
    console.error(
      `[vendor-duckdb-ext] FAILED: hash mismatch for ${NAME}\n  expected ${EXPECTED_SHA256} (${EXPECTED_BYTES} bytes)\n  actual   ${actual} (${bytes.length} bytes)`,
    );
    process.exit(1);
  }
  await mkdir(dirname(target), { recursive: true });
  await writeFile(`${target}.tmp`, bytes);
  await rename(`${target}.tmp`, target);
  console.log(`[vendor-duckdb-ext] ${NAME} ${DUCKDB_VERSION}: ${bytes.length} bytes, SHA-256 verified`);
}
