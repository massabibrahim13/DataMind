// Fails the build if any file in dist/ reaches 24 MiB. Cloudflare Pages rejects files over 25 MiB.
import { readdir, stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const LIMIT = 24 * 1024 * 1024;
const dist = fileURLToPath(new URL('../dist', import.meta.url));

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

let count = 0;
let total = 0;
let largest = { path: '', size: 0 };
const over: Array<{ path: string; size: number }> = [];
for await (const path of walk(dist)) {
  const { size } = await stat(path);
  count += 1;
  total += size;
  if (size > largest.size) largest = { path, size };
  if (size >= LIMIT) over.push({ path, size });
}

const mib = (n: number): string => `${(n / 1024 / 1024).toFixed(2)} MiB`;
console.log(
  `[check-dist-size] ${count} files, ${mib(total)} total, largest ${relative(dist, largest.path)} (${mib(largest.size)})`,
);
if (over.length > 0) {
  for (const f of over) console.error(`[check-dist-size] TOO LARGE: ${relative(dist, f.path)} is ${mib(f.size)}`);
  console.error(`[check-dist-size] FAILED: files must stay under ${mib(LIMIT)}`);
  process.exit(1);
}
