// Deterministic synthetic fixtures for M0 experiments (written to .data/, never committed).
// Usage: node --max-old-space-size=8192 scripts/gen-fixtures.mjs [csv] [xlsx] [structure]
import * as fs from 'node:fs';
import { createWriteStream, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as XLSX from 'xlsx';

XLSX.set_fs(fs); // required for writeFile with the ESM build in Node

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const OUT = join(ROOT, '.data');
const what = process.argv.slice(2);
const want = (k) => what.length === 0 || what.includes(k);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const REGIONS = ['North', 'South', 'East', 'West', 'Central'];
const CHANNELS = ['Online', 'Store'];
const CATEGORIES = ['Electronics', 'Home', 'Garden', 'Toys', 'Sports', 'Books'];
const PRODUCTS = Array.from({ length: 40 }, (_, i) => `P${String(i + 1).padStart(2, '0')}`);
const DAY0 = Date.UTC(2024, 0, 1);
const HEADER = ['order_id', 'order_date', 'region', 'channel', 'category', 'product', 'units', 'unit_price', 'revenue', 'discount_pct', 'customer_id', 'returned'];

function row(rand, i) {
  const day = Math.floor(rand() * 731);
  const units = 1 + Math.floor(rand() * 20);
  const price = Math.round((2.5 + rand() * 1996.5) * 100) / 100;
  const disc = Math.round(rand() * 30) / 100;
  const revenue = Math.round(units * price * (1 - disc) * 100) / 100;
  return {
    order_id: i + 1,
    day,
    region: REGIONS[Math.floor(rand() * REGIONS.length)],
    channel: CHANNELS[Math.floor(rand() * 2)],
    category: CATEGORIES[Math.floor(rand() * CATEGORIES.length)],
    product: PRODUCTS[Math.floor(rand() * PRODUCTS.length)],
    units,
    price,
    revenue,
    disc,
    customer: `C${String(1 + Math.floor(rand() * 200000)).padStart(6, '0')}`,
    returned: rand() < 0.05,
  };
}

const iso = (day) => new Date(DAY0 + day * 86400000).toISOString().slice(0, 10);

async function writeCsv(name, n) {
  mkdirSync(join(OUT, 'csv'), { recursive: true });
  const path = join(OUT, 'csv', name);
  const ws = createWriteStream(path);
  const rand = mulberry32(42);
  ws.write(`${HEADER.join(',')}\n`);
  let buf = [];
  for (let i = 0; i < n; i++) {
    const r = row(rand, i);
    buf.push(`${r.order_id},${iso(r.day)},${r.region},${r.channel},${r.category},${r.product},${r.units},${r.price.toFixed(2)},${r.revenue.toFixed(2)},${r.disc.toFixed(2)},${r.customer},${r.returned}`);
    if (buf.length === 20000) {
      if (!ws.write(`${buf.join('\n')}\n`)) await new Promise((res) => ws.once('drain', res));
      buf = [];
    }
  }
  if (buf.length) ws.write(`${buf.join('\n')}\n`);
  await new Promise((res) => ws.end(res));
  console.log(`${name}: ${n} rows, ${(statSync(path).size / 2 ** 20).toFixed(1)} MiB`);
}

function writeXlsx(name, n) {
  mkdirSync(join(OUT, 'excel'), { recursive: true });
  const rand = mulberry32(7);
  const aoa = [HEADER];
  for (let i = 0; i < n; i++) {
    const r = row(rand, i);
    // Dates as Excel serial numbers (1900 system), like real workbooks.
    aoa.push([r.order_id, 45292 + r.day, r.region, r.channel, r.category, r.product, r.units, r.price, r.revenue, r.disc, r.customer, r.returned]);
  }
  const ws = XLSX.utils.aoa_to_sheet(aoa, { dense: true });
  const data = ws['!data'];
  for (let R = 1; R < data.length; R++) {
    if (data[R][1]) data[R][1].z = 'yyyy-mm-dd';
    if (data[R][9]) data[R][9].z = '0%';
  }
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Orders');
  const path = join(OUT, 'excel', name);
  XLSX.writeFile(wb, path, { bookType: 'xlsx', compression: true });
  console.log(`${name}: ${n} rows x ${HEADER.length} cols, ${(statSync(path).size / 2 ** 20).toFixed(1)} MiB`);
}

function writeStructure() {
  mkdirSync(join(OUT, 'excel'), { recursive: true });
  const ws = {};
  const set = (addr, cell) => {
    ws[addr] = cell;
  };
  set('A1', { t: 's', v: 'Quarterly Sales Report' });
  set('A2', { t: 's', v: 'Order' });
  set('C2', { t: 's', v: 'Sales' });
  set('G2', { t: 's', v: 'Returns' });
  ['ID', 'Date', 'Region', 'Units', 'Price', 'Discount', 'Returned', 'Net', 'Notes'].forEach((h, i) => set(`${XLSX.utils.encode_col(i)}3`, { t: 's', v: h }));
  const rows = [
    [1001, 45658, 'North', 3, 19.99, 0.1, false],
    [1002, 45659, 'South', 1, 249.0, 0, true],
    [1003, 45660, 'East', 5, 4.5, 0.25, false],
    [1004, 45661, 'West', 2, 99.95, 0.05, false],
    [1005, 45662, 'West', 7, 12.0, 0, false],
  ];
  rows.forEach((r, i) => {
    const R = 4 + i;
    set(`A${R}`, { t: 'n', v: r[0] });
    set(`B${R}`, { t: 'n', v: r[1], z: 'dd/mm/yyyy' });
    set(`C${R}`, { t: 's', v: r[2] });
    set(`D${R}`, { t: 'n', v: r[3] });
    set(`E${R}`, { t: 'n', v: r[4], z: '"€"#,##0.00' });
    set(`F${R}`, { t: 'n', v: r[5], z: '0.0%' });
    set(`G${R}`, { t: 'b', v: r[6] });
    const net = Math.round(r[3] * r[4] * (1 - r[5]) * 100) / 100;
    // Row 5 has a formula WITHOUT a cached value (as written by some generators).
    set(`H${R}`, R === 5 ? { t: 'n', f: `D${R}*E${R}*(1-F${R})` } : { t: 'n', v: net, f: `D${R}*E${R}*(1-F${R})` });
    set(`I${R}`, { t: 's', v: `note ${R}` });
  });
  ws['!ref'] = 'A1:I8';
  ws['!merges'] = [
    XLSX.utils.decode_range('A1:I1'),
    XLSX.utils.decode_range('A2:B2'),
    XLSX.utils.decode_range('C2:F2'),
    XLSX.utils.decode_range('G2:H2'),
    XLSX.utils.decode_range('C7:C8'), // merged DATA cell (West spans two rows)
  ];
  ws['!rows'] = [];
  ws['!rows'][5] = { hidden: true }; // row 6 hidden
  ws['!cols'] = [];
  ws['!cols'][8] = { hidden: true }; // column I hidden
  const lookup = XLSX.utils.aoa_to_sheet([['Region', 'Manager'], ['North', 'A'], ['South', 'B']]);
  for (const [name, bookType, date1904] of [
    ['structure.xlsx', 'xlsx', false],
    ['structure.xls', 'biff8', false],
    ['structure_1904.xlsx', 'xlsx', true],
  ]) {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, structuredClone(ws), 'Report');
    XLSX.utils.book_append_sheet(wb, structuredClone(lookup), 'Lookup');
    if (date1904) wb.Workbook = { WBProps: { date1904: true } };
    XLSX.writeFile(wb, join(OUT, 'excel', name), { bookType });
    console.log(`${name} written`);
  }
}

if (want('csv')) {
  await writeCsv('retail_1m.csv', 1_000_000);
  await writeCsv('retail_5m.csv', 5_000_000);
}
if (want('xlsx')) {
  writeXlsx('orders_50k.xlsx', 50_000);
  writeXlsx('orders_300k.xlsx', 300_000);
  writeXlsx('orders_600k.xlsx', 600_000);
}
if (want('structure')) writeStructure();
