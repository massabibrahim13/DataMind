import { createHash } from 'node:crypto';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import { createNodeDuckDb, type NodeDuckDbHandle } from '../../../tests/helpers/duckdb-node';
import {
  buildCanonicalRowsSql,
  buildChecksumHeader,
  CHECKSUM_CONTROL_CHARS,
  type ChecksumColumnDef,
  computeChecksumFromCanonicalRows,
  createStreamingRowChecksum,
} from './checksum';

describe('dm-rowsha256-v1 canonical checksum & DuckDB parity (DATA_INTEGRITY §5, U8)', () => {
  let duck: NodeDuckDbHandle | null = null;

  afterAll(async () => {
    if (duck) await duck.close();
  });

  it('matches pinned golden SHA-256 vector across every SQL type, NULLs, separators, and non-ASCII text', async () => {
    const columns: ChecksumColumnDef[] = [
      { name: '_dm_row_id', duckdbType: 'BIGINT' },
      { name: 'flag', duckdbType: 'BOOLEAN' },
      { name: 'qty', duckdbType: 'BIGINT' },
      { name: 'amt', duckdbType: 'DECIMAL(38, 2)' },
      { name: 'flt', duckdbType: 'DOUBLE' },
      { name: 'dt', duckdbType: 'DATE' },
      { name: 'ts', duckdbType: 'TIMESTAMP' },
      { name: 'txt', duckdbType: 'VARCHAR' },
    ];

    const canonicalRows: Array<Array<string | null>> = [
      ['1', 'true', '-42', '12.30', '3.5', '2024-01-15', '2024-01-15 09:30:00.000000', 'hello\\Nworld'],
      ['2', null, '0', '-0.50', 'nan', null, null, `café${CHECKSUM_CONTROL_CHARS.US}€${CHECKSUM_CONTROL_CHARS.RS}end`],
    ];

    const actual = await computeChecksumFromCanonicalRows(columns, canonicalRows);

    // Build expected byte payload independently with Node crypto to pin exact wire format.
    const { US, RS } = CHECKSUM_CONTROL_CHARS;
    const header = [
      'dm-rowsha256-v1',
      '8',
      '_dm_row_id',
      'BIGINT',
      'flag',
      'BOOLEAN',
      'qty',
      'BIGINT',
      'amt',
      'DECIMAL(38, 2)',
      'flt',
      'DOUBLE',
      'dt',
      'DATE',
      'ts',
      'TIMESTAMP',
      'txt',
      'VARCHAR',
    ].join(US);

    const enc = (s: string | null) => (s === null ? '\\N' : `${Buffer.byteLength(s, 'utf8')}:${s}`);
    const row1 = (canonicalRows[0] ?? []).map(enc).join(US);
    const row2 = (canonicalRows[1] ?? []).map(enc).join(US);
    const expected = createHash('sha256').update(`${header}${RS}${row1}${RS}${row2}`, 'utf8').digest('hex');

    expect(buildChecksumHeader(columns)).toBe(header);
    expect(actual).toBe(expected);
    expect(actual).toBe('903bb919b5eb8403dc21b32a8d93bb956c2c9153c52342ab060fc418045cf3e3');
  });

  it('produces identical digest from DuckDB SQL streaming and detects value swaps/shifts (I2)', async () => {
    // Explicitly disable cache pre-seeding here so U8 exercises the full loopback HTTP extension fetch path.
    duck = await createNodeDuckDb({ loadParquet: true, preseedExtensionCache: false });
    const { conn } = duck;

    const columns: ChecksumColumnDef[] = [
      { name: '_dm_row_id', duckdbType: 'BIGINT' },
      { name: 'flag', duckdbType: 'BOOLEAN' },
      { name: 'qty', duckdbType: 'BIGINT' },
      { name: 'amt', duckdbType: 'DECIMAL(38, 2)' },
      { name: 'flt', duckdbType: 'DOUBLE' },
      { name: 'dt', duckdbType: 'DATE' },
      { name: 'ts', duckdbType: 'TIMESTAMP' },
      { name: 'txt', duckdbType: 'VARCHAR' },
    ];

    await conn.query(`
      CREATE OR REPLACE TEMP TABLE gv AS
      SELECT 1::BIGINT AS _dm_row_id, true AS flag, -42::BIGINT AS qty, 12.30::DECIMAL(38,2) AS amt,
             3.5::DOUBLE AS flt, DATE '2024-01-15' AS dt, TIMESTAMP '2024-01-15 09:30:00' AS ts, 'hello\\Nworld' AS txt
      UNION ALL
      SELECT 2::BIGINT, NULL::BOOLEAN, 0::BIGINT, -0.50::DECIMAL(38,2),
             'nan'::DOUBLE, NULL::DATE, NULL::TIMESTAMP, ('café' || chr(31) || '€' || chr(30) || 'end')
    `);

    const stream = await conn.send(buildCanonicalRowsSql('gv', columns));
    const hasher = await createStreamingRowChecksum(columns);
    for await (const batch of stream) {
      const vec = batch.getChild('_dm_row_str');
      for (let i = 0; i < batch.numRows; i++) {
        hasher.appendRowLine(String(vec?.get(i) ?? ''));
      }
    }
    const duckdbDigest = hasher.digest();

    // Check against reference TypeScript digest!
    const tsDigest = await computeChecksumFromCanonicalRows(columns, [
      ['1', 'true', '-42', '12.30', '3.5', '2024-01-15', '2024-01-15 09:30:00.000000', 'hello\\Nworld'],
      ['2', null, '0', '-0.50', 'nan', null, null, `café${CHECKSUM_CONTROL_CHARS.US}€${CHECKSUM_CONTROL_CHARS.RS}end`],
    ]);
    expect(duckdbDigest).toBe(tsDigest);

    // Parquet round-trip check (proves U8 + I2): write to Parquet buffer, read back, verify identical checksum.
    await conn.query("COPY gv TO 'gv.parquet' (FORMAT parquet, COMPRESSION zstd)");
    const streamParquet = await conn.send(buildCanonicalRowsSql("read_parquet('gv.parquet')", columns));
    const hasherPq = await createStreamingRowChecksum(columns);
    for await (const batch of streamParquet) {
      const vec = batch.getChild('_dm_row_str');
      for (let i = 0; i < batch.numRows; i++) {
        hasherPq.appendRowLine(String(vec?.get(i) ?? ''));
      }
    }
    expect(hasherPq.digest()).toBe(duckdbDigest);

    // Swapping a cell between row 1 and row 2 MUST change the digest.
    await conn.query(
      'CREATE OR REPLACE TEMP TABLE gv_swapped AS SELECT 2::BIGINT AS _dm_row_id, flag, qty, amt, flt, dt, ts, txt FROM gv WHERE _dm_row_id = 1 UNION ALL SELECT 1::BIGINT, flag, qty, amt, flt, dt, ts, txt FROM gv WHERE _dm_row_id = 2',
    );
    const swappedStream = await conn.send(buildCanonicalRowsSql('gv_swapped', columns));
    const hasherSwap = await createStreamingRowChecksum(columns);
    for await (const batch of swappedStream) {
      const vec = batch.getChild('_dm_row_str');
      for (let i = 0; i < batch.numRows; i++) {
        hasherSwap.appendRowLine(String(vec?.get(i) ?? ''));
      }
    }
    expect(hasherSwap.digest()).not.toBe(duckdbDigest);
  }, 20_000);

  it('distinguishes literal "\\N" text, 0x1E/0x1F separators, and NULL unambiguously (property test)', async () => {
    const cols: ChecksumColumnDef[] = [
      { name: 'a', duckdbType: 'VARCHAR' },
      { name: 'b', duckdbType: 'VARCHAR' },
    ];
    await fc.assert(
      fc.asyncProperty(
        fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        fc.option(fc.string({ maxLength: 20 }), { nil: null }),
        async (v1, v2) => {
          const d1 = await computeChecksumFromCanonicalRows(cols, [[v1, v2]]);
          // Ensure literal '\\N' never collides with SQL null if v1 or v2 is null
          if (v1 === null) {
            const dLiteral = await computeChecksumFromCanonicalRows(cols, [['\\N', v2]]);
            expect(dLiteral).not.toBe(d1);
          }
          // Ensure cell containing delimiter never collides with shifted cell split
          const dConcatSplit = await computeChecksumFromCanonicalRows(cols, [
            [`${v1 ?? ''}${CHECKSUM_CONTROL_CHARS.US}${v2 ?? ''}`, ''],
          ]);
          if (v2 !== '') {
            expect(dConcatSplit).not.toBe(d1);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
