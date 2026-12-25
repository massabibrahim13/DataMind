// Verifies DataMind's committed synthetic samples against docs/SAMPLES.md schemas and reference values
// using real detection and DuckDB projection.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as xlsx from 'xlsx';
import { buildExcelRawArrowIpc } from '../../src/engine/ingest/arrow-ipc';
import { detectAndProposeImport } from '../../src/engine/ingest/detect';
import { extractExcelRegion, summarizeExcelWorkbook, type XlsxApi } from '../../src/engine/ingest/excel';
import { buildCsvStageSql, compileImportProjectionSql } from '../../src/engine/ingest/sql-compiler';
import { createNodeDuckDb, type NodeDuckDbHandle } from '../helpers/duckdb-node';

const SAMPLES_DIR = join(process.cwd(), 'public', 'samples');

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('Synthetic sample datasets (public/samples/ & docs/SAMPLES.md)', () => {
  let duck: NodeDuckDbHandle;

  beforeAll(async () => {
    duck = await createNodeDuckDb(true);
  }, 30_000);

  afterAll(async () => {
    await (duck as NodeDuckDbHandle | undefined)?.close();
  });

  it('imports retail_sales_synthetic.csv with 0 decisions/failures and exact reference revenue & units', async () => {
    const bytes = readFileSync(join(SAMPLES_DIR, 'retail_sales_synthetic.csv'));
    const blob = new Blob([bytes]);
    const detected = await detectAndProposeImport({
      sourceId: 'src_sample_retail',
      specId: 'spec_sample_retail',
      fileName: 'retail_sales_synthetic.csv',
      byteSize: bytes.byteLength,
      sha256: sha256Hex(bytes),
      blob,
      loadXlsx: async () => xlsx as unknown as XlsxApi,
    });

    expect(detected.report.needsDecision).toEqual([]);
    expect(detected.report.estimatedColumnCount).toBe(10);

    await duck.db.registerFileBuffer('retail_sample.csv', new Uint8Array(bytes));
    const spec = detected.proposedSpec;
    if (!spec.dialect) throw new Error('Expected CSV dialect');
    await duck.conn.query('DROP TABLE IF EXISTS stg_rejects;');
    await duck.conn.query(buildCsvStageSql('retail_sample.csv', spec.dialect, spec.columns.length));
    const compiled = compileImportProjectionSql(spec, 'csv', 'record', false);
    await duck.conn.query(compiled.createProjectedSql);
    await duck.conn.query(compiled.createSidecarSql);

    const summary = (
      await duck.conn.query(
        `SELECT count(*)::BIGINT AS rows,
                SUM(units_sold)::BIGINT AS units,
                ROUND(SUM(net_revenue_usd), 2)::VARCHAR AS rev,
                SUM(CASE WHEN express_shipping THEN 1 ELSE 0 END)::BIGINT AS express_n,
                (SELECT count(*)::BIGINT FROM stg_sidecar) AS fail_n
         FROM stg_projected`,
      )
    )
      .toArray()[0]
      ?.toJSON();

    expect(summary).toEqual({
      rows: 40n,
      units: 260n,
      rev: '57907.00',
      express_n: 14n,
      fail_n: 0n,
    });

    const regions = (
      await duck.conn.query(
        'SELECT region, count(*)::BIGINT AS rows, ROUND(SUM(net_revenue_usd), 2)::VARCHAR AS rev FROM stg_projected GROUP BY region ORDER BY region',
      )
    )
      .toArray()
      .map((r) => r.toJSON());

    expect(regions).toEqual([
      { region: 'East', rows: 10n, rev: '11196.00' },
      { region: 'North', rows: 10n, rev: '15440.00' },
      { region: 'South', rows: 10n, rev: '17518.00' },
      { region: 'West', rows: 10n, rev: '13753.00' },
    ]);

    await duck.conn.query(
      'DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar;',
    );
    await duck.db.dropFile('retail_sample.csv');
  });

  it('imports customers_synthetic.csv preserving leading-zero postal codes and exact totals', async () => {
    const bytes = readFileSync(join(SAMPLES_DIR, 'customers_synthetic.csv'));
    const blob = new Blob([bytes]);
    const detected = await detectAndProposeImport({
      sourceId: 'src_sample_customers',
      specId: 'spec_sample_customers',
      fileName: 'customers_synthetic.csv',
      byteSize: bytes.byteLength,
      sha256: sha256Hex(bytes),
      blob,
      loadXlsx: async () => xlsx as unknown as XlsxApi,
    });

    expect(detected.report.needsDecision).toEqual([]);
    const postalCol = detected.proposedSpec.columns.find((c) => c.name === 'postal_code');
    expect(postalCol?.type).toBe('text');
    expect(postalCol?.role).toBe('identifier');

    await duck.db.registerFileBuffer('customers_sample.csv', new Uint8Array(bytes));
    const spec = detected.proposedSpec;
    if (!spec.dialect) throw new Error('Expected CSV dialect');
    await duck.conn.query('DROP TABLE IF EXISTS stg_rejects;');
    await duck.conn.query(buildCsvStageSql('customers_sample.csv', spec.dialect, spec.columns.length));
    const compiled = compileImportProjectionSql(spec, 'csv', 'record', false);
    await duck.conn.query(compiled.createProjectedSql);

    const summary = (
      await duck.conn.query(
        `SELECT count(*)::BIGINT AS rows,
                SUM(CASE WHEN active THEN 1 ELSE 0 END)::BIGINT AS active_n,
                ROUND(SUM(lifetime_spend_usd), 2)::VARCHAR AS spend,
                SUM(CASE WHEN starts_with(postal_code, '0') THEN 1 ELSE 0 END)::BIGINT AS zero_zips
         FROM stg_projected`,
      )
    )
      .toArray()[0]
      ?.toJSON();

    expect(summary).toEqual({
      rows: 30n,
      active_n: 24n,
      spend: '144882.50',
      zero_zips: 24n,
    });

    await duck.conn.query('DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected;');
    await duck.db.dropFile('customers_sample.csv');
  });

  it('imports both sheets of financials_synthetic.xlsx via Arrow IPC with exact currency sums', async () => {
    const bytes = readFileSync(join(SAMPLES_DIR, 'financials_synthetic.xlsx'));
    const blob = new Blob([bytes]);
    const sha = sha256Hex(bytes);
    const loadXlsx = async () => xlsx as unknown as XlsxApi;

    for (const [sheetName, expectedRows] of [
      ['Transactions', 24n],
      ['FX_Rates', 6n],
    ] as const) {
      const detected = await detectAndProposeImport({
        sourceId: 'src_sample_fin',
        specId: `spec_${sheetName}`,
        fileName: 'financials_synthetic.xlsx',
        byteSize: bytes.byteLength,
        sha256: sha,
        blob,
        loadXlsx,
        overrides: {
          sheet: sheetName,
          decisions: { sheet_selection: sheetName },
        },
      });

      expect(detected.report.needsDecision).toEqual([]);
      const wb = xlsx.read(bytes, {
        type: 'array',
        dense: true,
        cellNF: true,
        cellFormula: true,
        cellStyles: true,
        bookVBA: false,
        cellDates: false,
        sheets: [sheetName],
      });
      const summary = summarizeExcelWorkbook(
        wb as unknown as Parameters<typeof summarizeExcelWorkbook>[0],
        xlsx as unknown as XlsxApi,
      );
      const region = summary.sheets.find((s) => s.name === sheetName)?.regions[0];
      if (!region) throw new Error(`Missing region for ${sheetName}`);
      const extraction = extractExcelRegion(
        wb as unknown as Parameters<typeof extractExcelRegion>[0],
        xlsx as unknown as XlsxApi,
        sheetName,
        region,
        {
          headerRows: detected.proposedSpec.headerRows,
          mergedDataPolicy: detected.proposedSpec.mergedDataPolicy,
          decisions: detected.proposedSpec.decisions,
        },
      );
      const ipc = buildExcelRawArrowIpc(detected.proposedSpec, extraction.stagingRows);
      await duck.conn.insertArrowFromIPCStream(ipc, { name: 'stg_raw', create: true });
      const compiled = compileImportProjectionSql(detected.proposedSpec, 'excel-arrow', 'cell', false);
      await duck.conn.query(compiled.createProjectedSql);

      const countRes = (await duck.conn.query('SELECT count(*)::BIGINT AS c FROM stg_projected'))
        .toArray()[0]
        ?.toJSON();
      expect(countRes?.c).toBe(expectedRows);

      if (sheetName === 'Transactions') {
        const currencyRows = (
          await duck.conn.query(
            'SELECT currency, ROUND(SUM(amount_local), 2)::VARCHAR AS total FROM stg_projected GROUP BY currency ORDER BY currency',
          )
        )
          .toArray()
          .map((r) => r.toJSON());

        expect(currencyRows).toEqual([
          { currency: 'EUR', total: '21803.00' },
          { currency: 'GBP', total: '24603.00' },
          { currency: 'USD', total: '19003.00' },
        ]);
      }

      await duck.conn.query('DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected;');
    }
  });
});
