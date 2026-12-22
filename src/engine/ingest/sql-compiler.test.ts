import { Field, Int32, makeVector, Schema, Table, tableToIPC, Utf8, type Vector, vectorFromArray } from 'apache-arrow';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeDuckDb, type NodeDuckDbHandle } from '../../../tests/helpers/duckdb-node';
import { buildCanonicalRowsSql, type ChecksumColumnDef, createStreamingRowChecksum } from './checksum';
import { ImportSpecSchema } from './specs';
import { buildCsvStageSql, buildSniffCsvSql, compileImportProjectionSql } from './sql-compiler';

describe('DuckDB SQL compiler (CSV staging, store_rejects, typed projection, sidecars)', () => {
  let duck: NodeDuckDbHandle;

  beforeAll(async () => {
    duck = await createNodeDuckDb(true);
  });

  afterAll(async () => {
    await duck.close();
  });

  it('stages CSV as VARCHAR, captures ragged CSV rejects + typed cast failures, and preserves row order & _dm_src_ref', async () => {
    const csvContent = [
      'Report Header Row',
      'id,zip,amount,pct,dt,flag,note',
      '1,02139,"$1,234.50",12.5%,25/03/2024,yes,"  padded text  "',
      '2,01002,(45.00),8.0%,NA,false,NA',
      '3,94107,"12,50",badpct,29/02/2023,maybe,ok',
      '4,BROKEN_ROW_TOO_FEW_COLS',
      '5,07030,$100.00,100%,01/04/2024,true,last',
    ].join('\n');

    await duck.db.registerFileBuffer('test_stage.csv', new TextEncoder().encode(csvContent));

    const sniffRes = await duck.conn.query(buildSniffCsvSql('test_stage.csv'));
    expect(sniffRes.numRows).toBe(1);

    const spec = ImportSpecSchema.parse({
      specVersion: 1,
      id: 'spec_csv_test',
      sourceId: 'src_csv_test',
      datasetName: 'csv test',
      format: 'csv',
      encoding: 'utf-8',
      dialect: {
        delimiter: ',',
        delimiterConfidence: 'high',
        quote: '"',
        escape: '"',
        hasHeader: true,
        headerConfidence: 'high',
        headerRowIndex: 1,
        leadingSkipRows: 1,
        lineEnding: 'lf',
      },
      headerRows: [1],
      columns: [
        {
          sourceIndex: 0,
          originalHeader: 'id',
          name: 'id',
          type: 'integer',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'identifier',
          defaultAggregation: 'none',
        },
        {
          sourceIndex: 1,
          originalHeader: 'zip',
          name: 'zip',
          type: 'text',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'identifier',
          defaultAggregation: 'none',
        },
        {
          sourceIndex: 2,
          originalHeader: 'amount',
          name: 'amount',
          type: 'decimal',
          decimalScale: 2,
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: true,
            currencySymbol: '$',
            isPercent: false,
          },
          role: 'measure.additive',
          defaultAggregation: 'sum',
        },
        {
          sourceIndex: 3,
          originalHeader: 'pct',
          name: 'pct',
          type: 'decimal',
          decimalScale: 3,
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: true,
          },
          role: 'measure.ratio',
          defaultAggregation: 'avg',
        },
        {
          sourceIndex: 4,
          originalHeader: 'dt',
          name: 'dt',
          type: 'date',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            dateFormat: '%d/%m/%Y',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'time',
          defaultAggregation: 'none',
        },
        {
          sourceIndex: 5,
          originalHeader: 'flag',
          name: 'flag',
          type: 'boolean',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'boolean',
          defaultAggregation: 'none',
        },
        {
          sourceIndex: 6,
          originalHeader: 'note',
          name: 'note',
          type: 'text',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'text',
          defaultAggregation: 'none',
        },
      ],
      nullTokens: ['', 'NA', 'N/A', 'null', 'NULL', 'None', '-'],
      applyNullTokens: true,
      mergedDataPolicy: 'keep-top-left',
      decisions: {},
      largeFileConfirmed: true,
      createdAt: '2026-12-22T00:00:00.000Z',
    });

    if (!spec.dialect) throw new Error('Expected csv dialect');
    await duck.conn.query(buildCsvStageSql('test_stage.csv', spec.dialect, spec.columns.length));
    const compiled = compileImportProjectionSql(spec, 'csv', 'line');
    await duck.conn.query(compiled.createProjectedSql);
    await duck.conn.query(compiled.createSidecarSql);

    // Check _dm_row_id invariant
    const idCheck = (await duck.conn.query(compiled.rowIdCheckSql)).toArray()[0]?.toJSON();
    expect(idCheck).toEqual({
      total_rows: 4n,
      distinct_ids: 4n,
      min_id: 1n,
      max_id: 4n,
      null_ids: 0n,
    });

    const rows = (
      await duck.conn.query(
        'SELECT _dm_row_id, _dm_src_ref, CAST(amount AS VARCHAR) AS amt_s, CAST(pct AS VARCHAR) AS pct_s, CAST(dt AS VARCHAR) AS dt_s, zip, flag, note FROM stg_projected ORDER BY _dm_row_id',
      )
    )
      .toArray()
      .map((r) => r.toJSON());

    // Row 1: exact parsing + whitespace preserved on quoted text column
    expect(rows[0]).toMatchObject({
      _dm_row_id: 1n,
      zip: '02139',
      amt_s: '1234.50',
      pct_s: '0.12500',
      dt_s: '2024-03-25',
      flag: true,
      note: '  padded text  ',
    });
    // Row 2: negative parentheses & null tokens
    expect(rows[1]).toMatchObject({
      _dm_row_id: 2n,
      amt_s: '-45.00',
      pct_s: '0.08000',
      dt_s: null,
      flag: false,
      note: null,
    });
    // Row 3: misplaced US decimal comma '12,50', badpct, invalid Feb 29 2023, invalid bool all null (no silent corruption!)
    expect(rows[2]).toMatchObject({
      _dm_row_id: 3n,
      amt_s: null,
      pct_s: null,
      dt_s: null,
      flag: null,
      note: 'ok',
    });
    // Row 4 in stg_projected came from line 7 ('5,...') after ragged line 6 was rejected; line ref jumps cleanly!
    expect(rows[3]).toMatchObject({
      _dm_row_id: 4n,
      amt_s: '100.00',
      pct_s: '1.00000',
      dt_s: '2024-04-01',
      flag: true,
    });
    expect(rows[3]?._dm_src_ref).not.toBe(rows[2]?._dm_src_ref);

    // Check failure sidecar captured ragged CSV reject (1 per line) + all 4 bad cell casts with original text
    const failures = (await duck.conn.query('SELECT column_name, raw_value FROM stg_sidecar ORDER BY column_name'))
      .toArray()
      .map((r) => r.toJSON());
    expect(failures).toHaveLength(5);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ column_name: '_row' }),
        { column_name: 'amount', raw_value: '12,50' },
        { column_name: 'dt', raw_value: '29/02/2023' },
        { column_name: 'flag', raw_value: 'maybe' },
        { column_name: 'pct', raw_value: 'badpct' },
      ]),
    );

    await duck.conn.query(
      'DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar; DROP TABLE IF EXISTS stg_rejects;',
    );
    await duck.db.dropFile('test_stage.csv');
  });

  it('compiles Arrow IPC Excel staging and streams deterministic dm-rowsha256-v1', async () => {
    const spec = ImportSpecSchema.parse({
      specVersion: 1,
      id: 'spec_xl',
      sourceId: 'src_xl',
      datasetName: 'xl',
      format: 'xlsx',
      sheet: 'Sheet1',
      headerRows: [0],
      columns: [
        {
          sourceIndex: 0,
          originalHeader: 'Revenue',
          name: 'Revenue',
          type: 'decimal',
          decimalScale: 2,
          parse: {
            locale: 'de-DE',
            decimalSeparator: ',',
            thousandsSeparator: '.',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'measure.additive',
          defaultAggregation: 'sum',
        },
      ],
      nullTokens: ['', 'NA'],
      applyNullTokens: true,
      mergedDataPolicy: 'keep-top-left',
      decisions: {},
      largeFileConfirmed: true,
      createdAt: '2026-12-22T00:00:00.000Z',
    });

    const schema = new Schema([
      new Field('_dm_row_id', new Int32(), false),
      new Field('_dm_src_ref', new Utf8(), false),
      new Field('raw_0', new Utf8(), true),
    ]);
    const cols: Record<string, Vector> = {
      _dm_row_id: makeVector(new Int32Array([1, 2])),
      _dm_src_ref: vectorFromArray(['Sheet1!A2', 'Sheet1!A3'], new Utf8()),
      raw_0: vectorFromArray(['1.234,56', 'NA'], new Utf8()),
    };
    const ipc = tableToIPC(new Table(schema, cols), 'stream');
    await duck.conn.insertArrowFromIPCStream(ipc, { name: 'stg_raw', create: true });

    const compiled = compileImportProjectionSql(spec, 'excel-arrow', 'cell', false);
    await duck.conn.query(compiled.createProjectedSql);
    await duck.conn.query(compiled.createSidecarSql);

    const rows = (
      await duck.conn.query(
        'SELECT _dm_row_id, _dm_src_ref, CAST(Revenue AS VARCHAR) AS rev FROM stg_projected ORDER BY _dm_row_id',
      )
    )
      .toArray()
      .map((r) => r.toJSON());
    expect(rows).toEqual([
      { _dm_row_id: 1n, _dm_src_ref: 'Sheet1!A2', rev: '1234.56' },
      { _dm_row_id: 2n, _dm_src_ref: 'Sheet1!A3', rev: null },
    ]);

    const sidecarCount = (await duck.conn.query('SELECT count(*)::BIGINT AS c FROM stg_sidecar'))
      .toArray()[0]
      ?.toJSON().c;
    expect(sidecarCount).toBe(0n);

    const colsDef: ChecksumColumnDef[] = compiled.finalColumns.map((c) => ({ name: c.name, duckdbType: c.duckdbType }));
    const stream = await duck.conn.send(buildCanonicalRowsSql('stg_projected', colsDef));
    const hasher = await createStreamingRowChecksum(colsDef);
    for await (const batch of stream) {
      const vec = batch.getChild('_dm_row_str');
      for (let i = 0; i < batch.numRows; i++) hasher.appendRowLine(String(vec?.get(i) ?? ''));
    }
    expect(hasher.digest()).toMatch(/^[0-9a-f]{64}$/);

    await duck.conn.query(
      'DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar;',
    );
  });

  it('handles clean CSV with 0 rejects cleanly (checking stg_rejects table existence)', async () => {
    await duck.db.registerFileBuffer('clean.csv', new TextEncoder().encode('k,v\n1,10\n2,20\n'));
    const spec = ImportSpecSchema.parse({
      specVersion: 1,
      id: 'spec_clean',
      sourceId: 'src_clean',
      datasetName: 'clean',
      format: 'csv',
      encoding: 'utf-8',
      dialect: {
        delimiter: ',',
        delimiterConfidence: 'high',
        quote: '"',
        escape: '"',
        hasHeader: true,
        headerConfidence: 'high',
        headerRowIndex: 0,
        leadingSkipRows: 0,
        lineEnding: 'lf',
      },
      headerRows: [0],
      columns: [
        {
          sourceIndex: 0,
          originalHeader: 'k',
          name: 'k',
          type: 'integer',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'identifier',
          defaultAggregation: 'none',
        },
        {
          sourceIndex: 1,
          originalHeader: 'v',
          name: 'v',
          type: 'integer',
          parse: {
            locale: 'en-US',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
          },
          role: 'measure.additive',
          defaultAggregation: 'sum',
        },
      ],
      nullTokens: [''],
      applyNullTokens: true,
      mergedDataPolicy: 'keep-top-left',
      decisions: {},
      largeFileConfirmed: true,
      createdAt: '2026-12-22T00:00:00.000Z',
    });

    await duck.conn.query('DROP TABLE IF EXISTS stg_rejects;');
    if (!spec.dialect) throw new Error('Expected csv dialect');
    await duck.conn.query(buildCsvStageSql('clean.csv', spec.dialect, spec.columns.length));
    const hasRejects =
      Number(
        (await duck.conn.query("SELECT count(*)::BIGINT AS c FROM duckdb_tables() WHERE table_name = 'stg_rejects'"))
          .toArray()[0]
          ?.toJSON().c ?? 0,
      ) > 0;
    const compiled = compileImportProjectionSql(spec, 'csv', 'record', hasRejects);
    await duck.conn.query(compiled.createProjectedSql);
    await duck.conn.query(compiled.createSidecarSql);
    const total = (await duck.conn.query('SELECT count(*)::BIGINT AS c FROM stg_projected')).toArray()[0]?.toJSON().c;
    expect(total).toBe(2n);
    await duck.conn.query(
      'DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar; DROP TABLE IF EXISTS stg_rejects;',
    );
    await duck.db.dropFile('clean.csv');
  });
});
