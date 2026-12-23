// Generates DataMind's 3 committed synthetic sample datasets in public/samples/ and outputs reference stats.
// Run: node scripts/samples/generate.ts
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as xlsx from 'xlsx';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SAMPLES_DIR = join(ROOT, 'public', 'samples');

function toExcelSerial1900(isoDate: string): number {
  const [yStr, mStr, dStr] = isoDate.split('-');
  const utc = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr));
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((utc - epoch) / 86_400_000);
}

function addDays(baseIso: string, days: number): string {
  const [y, m, d] = baseIso.split('-').map(Number);
  const dt = new Date(Date.UTC(y ?? 2025, (m ?? 1) - 1, (d ?? 1) + days));
  return dt.toISOString().slice(0, 10);
}

function generateRetailSales(): {
  csv: string;
  rowCount: number;
  totalUnits: number;
  netRevenueSumCents: number;
  expressTrueCount: number;
  byRegion: Record<string, { rows: number; revenueCents: number }>;
} {
  const regions = ['North', 'South', 'East', 'West'] as const;
  const categories = [
    { name: 'Electronics', skuPrefix: 'EL', priceUsd: 240 },
    { name: 'Furniture', skuPrefix: 'FN', priceUsd: 400 },
    { name: 'Office Supplies', skuPrefix: 'OS', priceUsd: 40 },
  ] as const;
  const discounts = [0, 0.05, 0.1, 0.15] as const;

  const lines = [
    'order_id,order_date,region,category,product_sku,units_sold,unit_price_usd,discount_rate,net_revenue_usd,express_shipping',
  ];

  let totalUnits = 0;
  let netRevenueSumCents = 0;
  let expressTrueCount = 0;
  const byRegion: Record<string, { rows: number; revenueCents: number }> = {};

  for (let i = 0; i < 40; i++) {
    const orderId = `ORD-${1001 + i}`;
    const orderDate = addDays('2025-01-03', i * 2);
    const region = regions[i % regions.length] ?? 'North';
    const cat = categories[i % categories.length] ?? categories[0];
    const sku = `SKU-${cat.skuPrefix}-${String(10 + (i % 12)).padStart(3, '0')}`;
    const units = 2 + ((i * 3) % 10);
    const unitPriceUsd = cat.priceUsd + (i % 3) * 20;
    const discountRate = discounts[i % discounts.length] ?? 0;
    const netCents = Math.round(units * unitPriceUsd * 100 * (1 - discountRate));
    const express = i % 3 === 0;

    totalUnits += units;
    netRevenueSumCents += netCents;
    if (express) expressTrueCount += 1;

    const rBucket = byRegion[region] ?? { rows: 0, revenueCents: 0 };
    rBucket.rows += 1;
    rBucket.revenueCents += netCents;
    byRegion[region] = rBucket;

    lines.push(
      [
        orderId,
        orderDate,
        region,
        cat.name,
        sku,
        String(units),
        unitPriceUsd.toFixed(2),
        discountRate.toFixed(2),
        (netCents / 100).toFixed(2),
        String(express),
      ].join(','),
    );
  }

  return {
    csv: `${lines.join('\n')}\n`,
    rowCount: 40,
    totalUnits,
    netRevenueSumCents,
    expressTrueCount,
    byRegion,
  };
}

function generateCustomers(): {
  csv: string;
  rowCount: number;
  activeCount: number;
  lifetimeSpendCents: number;
  leadingZeroPostalCount: number;
  bySegment: Record<string, number>;
} {
  const prefixes = ['Alpine', 'Boreal', 'Cedar', 'Harbor', 'Prairie', 'Summit'] as const;
  const suffixes = ['Supply', 'Traders', 'Works', 'Goods', 'Partner'] as const;
  const segments = ['Enterprise', 'Mid-Market', 'Small Business'] as const;
  const countries = ['US', 'CA', 'UK', 'DE', 'JP'] as const;
  const postalCodes = [
    '02139',
    '07030',
    '01852',
    '04101',
    '03801',
    '06511',
    '08540',
    '02903',
    '05401',
    '01002',
    '94107',
    '60611',
    '10013',
    '02446',
    '01970',
  ] as const;

  const lines = ['customer_id,account_name,segment,country,postal_code,signup_date,lifetime_spend_usd,active'];

  let activeCount = 0;
  let lifetimeSpendCents = 0;
  let leadingZeroPostalCount = 0;
  const bySegment: Record<string, number> = {};

  for (let i = 0; i < 30; i++) {
    const customerId = `CUST-${String(i + 1).padStart(4, '0')}`;
    const p = prefixes[i % prefixes.length] ?? 'Alpine';
    const s = suffixes[Math.floor(i / prefixes.length) % suffixes.length] ?? 'Supply';
    const accountName = `${p} ${s} ${String(i + 1).padStart(2, '0')}`;
    const segment = segments[i % segments.length] ?? 'Enterprise';
    const country = countries[i % countries.length] ?? 'US';
    const postal = postalCodes[i % postalCodes.length] ?? '02139';
    const signupDate = addDays('2024-02-01', i * 11);
    const spendCents = (1500 + ((i * 425) % 8500)) * 100 + (i % 2) * 50;
    const active = i % 5 !== 4;

    if (active) activeCount += 1;
    if (postal.startsWith('0')) leadingZeroPostalCount += 1;
    lifetimeSpendCents += spendCents;
    bySegment[segment] = (bySegment[segment] ?? 0) + 1;

    lines.push(
      [
        customerId,
        accountName,
        segment,
        country,
        postal,
        signupDate,
        (spendCents / 100).toFixed(2),
        String(active),
      ].join(','),
    );
  }

  return {
    csv: `${lines.join('\n')}\n`,
    rowCount: 30,
    activeCount,
    lifetimeSpendCents,
    leadingZeroPostalCount,
    bySegment,
  };
}

function generateFinancialsXlsx(): {
  buffer: Uint8Array;
  txnRows: number;
  approvedCount: number;
  amountSumByCurrencyCents: Record<string, number>;
  fxRows: number;
} {
  const wb = xlsx.utils.book_new();

  const txnSheet: xlsx.WorkSheet = {
    '!ref': 'A1:G25',
  };
  const headers = ['txn_id', 'posting_date', 'cost_center', 'account_code', 'currency', 'amount_local', 'approved'];
  for (let c = 0; c < headers.length; c++) {
    const addr = xlsx.utils.encode_cell({ r: 0, c });
    txnSheet[addr] = { t: 's', v: headers[c] ?? '' };
  }

  const costCenters = ['Engineering', 'Operations', 'Sales', 'Support'] as const;
  const accounts = ['AC-4010', 'AC-5100', 'AC-6200', 'AC-7300'] as const;
  const currencies = ['USD', 'EUR', 'GBP'] as const;

  let approvedCount = 0;
  const amountSumByCurrencyCents: Record<string, number> = {};

  for (let i = 0; i < 24; i++) {
    const r = i + 1;
    const txnId = `TXN-${2001 + i}`;
    const postingDateIso = addDays('2025-01-05', i * 2);
    const serial = toExcelSerial1900(postingDateIso);
    const cc = costCenters[i % costCenters.length] ?? 'Engineering';
    const acct = accounts[i % accounts.length] ?? 'AC-4010';
    const currency = currencies[i % currencies.length] ?? 'USD';
    const amountCents = (800 + ((i * 350) % 4200)) * 100 + (i % 4) * 25;
    const approved = i % 6 !== 5;

    if (approved) approvedCount += 1;
    amountSumByCurrencyCents[currency] = (amountSumByCurrencyCents[currency] ?? 0) + amountCents;

    txnSheet[xlsx.utils.encode_cell({ r, c: 0 })] = { t: 's', v: txnId };
    txnSheet[xlsx.utils.encode_cell({ r, c: 1 })] = { t: 'n', v: serial, z: 'yyyy-mm-dd' };
    txnSheet[xlsx.utils.encode_cell({ r, c: 2 })] = { t: 's', v: cc };
    txnSheet[xlsx.utils.encode_cell({ r, c: 3 })] = { t: 's', v: acct };
    txnSheet[xlsx.utils.encode_cell({ r, c: 4 })] = { t: 's', v: currency };
    txnSheet[xlsx.utils.encode_cell({ r, c: 5 })] = { t: 'n', v: amountCents / 100, z: '0.00' };
    txnSheet[xlsx.utils.encode_cell({ r, c: 6 })] = { t: 'b', v: approved };
  }

  xlsx.utils.book_append_sheet(wb, txnSheet, 'Transactions');

  const fxSheet: xlsx.WorkSheet = {
    '!ref': 'A1:D7',
  };
  const fxHeaders = ['effective_date', 'currency', 'usd_per_unit', 'source_note'];
  for (let c = 0; c < fxHeaders.length; c++) {
    fxSheet[xlsx.utils.encode_cell({ r: 0, c })] = { t: 's', v: fxHeaders[c] ?? '' };
  }
  const fxRowsData = [
    ['2025-01-01', 'USD', 1.0, 'Synthetic USD base rate (Jan)'],
    ['2025-01-01', 'EUR', 1.085, 'Synthetic EUR rate (Jan)'],
    ['2025-01-01', 'GBP', 1.264, 'Synthetic GBP rate (Jan)'],
    ['2025-02-01', 'USD', 1.0, 'Synthetic USD base rate (Feb)'],
    ['2025-02-01', 'EUR', 1.092, 'Synthetic EUR rate (Feb)'],
    ['2025-02-01', 'GBP', 1.271, 'Synthetic GBP rate (Feb)'],
  ] as const;

  for (let i = 0; i < fxRowsData.length; i++) {
    const r = i + 1;
    const row = fxRowsData[i];
    if (!row) continue;
    const [effDate, cur, rate, note] = row;
    fxSheet[xlsx.utils.encode_cell({ r, c: 0 })] = { t: 'n', v: toExcelSerial1900(effDate), z: 'yyyy-mm-dd' };
    fxSheet[xlsx.utils.encode_cell({ r, c: 1 })] = { t: 's', v: cur };
    fxSheet[xlsx.utils.encode_cell({ r, c: 2 })] = { t: 'n', v: rate, z: '0.0000' };
    fxSheet[xlsx.utils.encode_cell({ r, c: 3 })] = { t: 's', v: note };
  }
  xlsx.utils.book_append_sheet(wb, fxSheet, 'FX_Rates');

  const out = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Uint8Array;
  return {
    buffer: out,
    txnRows: 24,
    approvedCount,
    amountSumByCurrencyCents,
    fxRows: fxRowsData.length,
  };
}

mkdirSync(SAMPLES_DIR, { recursive: true });
const retail = generateRetailSales();
const customers = generateCustomers();
const financials = generateFinancialsXlsx();

writeFileSync(join(SAMPLES_DIR, 'retail_sales_synthetic.csv'), retail.csv, 'utf8');
writeFileSync(join(SAMPLES_DIR, 'customers_synthetic.csv'), customers.csv, 'utf8');
writeFileSync(join(SAMPLES_DIR, 'financials_synthetic.xlsx'), financials.buffer);

console.log(
  JSON.stringify(
    {
      retail: {
        rowCount: retail.rowCount,
        totalUnits: retail.totalUnits,
        netRevenueSumUsd: (retail.netRevenueSumCents / 100).toFixed(2),
        expressTrueCount: retail.expressTrueCount,
        byRegion: Object.fromEntries(
          Object.entries(retail.byRegion).map(([k, v]) => [
            k,
            { rows: v.rows, revenueUsd: (v.revenueCents / 100).toFixed(2) },
          ]),
        ),
      },
      customers: {
        rowCount: customers.rowCount,
        activeCount: customers.activeCount,
        lifetimeSpendUsd: (customers.lifetimeSpendCents / 100).toFixed(2),
        leadingZeroPostalCount: customers.leadingZeroPostalCount,
        bySegment: customers.bySegment,
      },
      financials: {
        txnRows: financials.txnRows,
        approvedCount: financials.approvedCount,
        amountSumByCurrencyUsd: Object.fromEntries(
          Object.entries(financials.amountSumByCurrencyCents).map(([k, v]) => [k, (v / 100).toFixed(2)]),
        ),
        fxRows: financials.fxRows,
      },
    },
    null,
    2,
  ),
);
