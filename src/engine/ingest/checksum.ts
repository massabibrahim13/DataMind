// Canonical row checksum format `dm-rowsha256-v1` (DATA_INTEGRITY §5).
// Pure framework-free serialization, DuckDB SQL compiler, and streaming hash-wasm calculator.
import { createSHA256 } from 'hash-wasm';
import type { VersionColumnSchema } from '../storage/db';

export const ROW_CHECKSUM_FORMAT = 'dm-rowsha256-v1' as const;

const US = '\u001f';
const RS = '\u001e';
const TEXT_ENCODER = new TextEncoder();

export interface ChecksumColumnDef {
  readonly name: string;
  readonly duckdbType: string;
}

/** Maps a DataMind ColumnType + optional decimalScale into the canonical DuckDB SQL type. */
export function toDuckDbColumnType(type: string, decimalScale = 4): string {
  switch (type) {
    case 'integer':
      return 'BIGINT';
    case 'decimal': {
      const s = Math.max(0, Math.min(18, decimalScale));
      return `DECIMAL(38, ${s})`;
    }
    case 'double':
      return 'DOUBLE';
    case 'boolean':
      return 'BOOLEAN';
    case 'date':
      return 'DATE';
    case 'datetime':
    case 'timestamp':
      return 'TIMESTAMP';
    default:
      return 'VARCHAR';
  }
}

export function schemaToChecksumColumns(schema: readonly VersionColumnSchema[]): ChecksumColumnDef[] {
  return schema.map((col) => {
    if (col.sqlType) return { name: col.name, duckdbType: col.sqlType };
    let duckdbType = 'VARCHAR';
    if (col.type === 'integer' || col.type === 'BIGINT') duckdbType = 'BIGINT';
    else if (col.type === 'boolean' || col.type === 'BOOLEAN') duckdbType = 'BOOLEAN';
    else if (col.type === 'date' || col.type === 'DATE') duckdbType = 'DATE';
    else if (col.type === 'datetime' || col.type === 'TIMESTAMP') duckdbType = 'TIMESTAMP';
    else if (col.type === 'double' || col.type === 'DOUBLE') duckdbType = 'DOUBLE';
    else if (col.type.startsWith('DECIMAL(')) duckdbType = col.type;
    else if (col.type === 'decimal') duckdbType = 'DECIMAL(38, 4)';
    return { name: col.name, duckdbType };
  });
}

export function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Builds the canonical dm-rowsha256-v1 header string before RS + rows. */
export function buildChecksumHeader(columns: readonly ChecksumColumnDef[]): string {
  const parts: string[] = [ROW_CHECKSUM_FORMAT, String(columns.length)];
  for (const col of columns) {
    parts.push(col.name, col.duckdbType);
  }
  return parts.join(US);
}

/** Encodes one pre-canonicalized field text or null as `byteLength:text` or `\N`. */
export function encodeChecksumField(canonicalText: string | null): string {
  if (canonicalText === null) return '\\N';
  const byteLen = TEXT_ENCODER.encode(canonicalText).byteLength;
  return `${byteLen}:${canonicalText}`;
}

export function buildCanonicalRowSqlExpr(col: ChecksumColumnDef): string {
  const q = quoteIdent(col.name);
  const t = col.duckdbType.toUpperCase();
  let textExpr: string;

  if (t === 'BOOLEAN') {
    textExpr = `CASE WHEN ${q} THEN 'true' ELSE 'false' END`;
  } else if (t === 'DATE') {
    textExpr = `strftime(${q}, '%Y-%m-%d')`;
  } else if (t === 'TIMESTAMP') {
    textExpr = `strftime(${q}, '%Y-%m-%d %H:%M:%S.%f')`;
  } else if (t === 'DOUBLE' || t === 'FLOAT') {
    textExpr = `CASE WHEN isnan(${q}) THEN 'nan' WHEN isinf(${q}) AND ${q} < 0 THEN '-inf' WHEN isinf(${q}) THEN 'inf' ELSE printf('%.17g', ${q}) END`;
  } else {
    textExpr = `CAST(${q} AS VARCHAR)`;
  }

  return `CASE WHEN ${q} IS NULL THEN '\\N' ELSE (CAST(strlen(${textExpr}) AS VARCHAR) || ':' || ${textExpr}) END`;
}

/**
 * Generates the SQL query selecting `_dm_row_line` ordered deterministically by `_dm_row_id ASC`.
 * Each returned row string uses `chr(31)` (US) between columns; the caller separates rows with `0x1E` (RS).
 */
export function buildCanonicalRowsSql(tableSql: string, columns: readonly ChecksumColumnDef[]): string {
  if (columns.length === 0) {
    return `SELECT '' AS _dm_row_str FROM ${tableSql} ORDER BY _dm_row_id ASC`;
  }
  const fieldExprs = columns.map(buildCanonicalRowSqlExpr);
  // Use `concat_ws(chr(31), ...)` in bounded groups instead of N chained `||` operators so
  // wide tables (>=500 columns) never exceed DuckDB's max_expression_depth (1000).
  const chunks: string[] = [];
  for (let i = 0; i < fieldExprs.length; i += 200) {
    const group = fieldExprs.slice(i, i + 200);
    chunks.push(`concat_ws(chr(31), ${group.join(', ')})`);
  }
  const rowConcat = chunks.length === 1 ? (chunks[0] ?? "''") : `concat_ws(chr(31), ${chunks.join(', ')})`;
  return `SELECT (${rowConcat}) AS _dm_row_str FROM ${tableSql} ORDER BY _dm_row_id ASC`;
}

/** Reference in-memory implementation used for golden-vector verification and small tables. */
export async function computeChecksumFromCanonicalRows(
  columns: readonly ChecksumColumnDef[],
  canonicalRows: Iterable<readonly (string | null)[]>,
): Promise<string> {
  const hasher = await createSHA256();
  hasher.init();
  hasher.update(TEXT_ENCODER.encode(buildChecksumHeader(columns)));
  const rsBytes = new Uint8Array([0x1e]);

  for (const row of canonicalRows) {
    hasher.update(rsBytes);
    const encoded = row.map(encodeChecksumField).join(US);
    hasher.update(TEXT_ENCODER.encode(encoded));
  }
  return hasher.digest('hex');
}

export interface StreamingChecksumSession {
  appendRowLine(rowLine: string): void;
  digest(): string;
}

export async function createStreamingRowChecksum(
  columns: readonly ChecksumColumnDef[],
): Promise<StreamingChecksumSession> {
  const hasher = await createSHA256();
  hasher.init();
  hasher.update(TEXT_ENCODER.encode(buildChecksumHeader(columns)));
  const rsBytes = new Uint8Array([0x1e]);

  return {
    appendRowLine(rowLine: string) {
      hasher.update(rsBytes);
      hasher.update(TEXT_ENCODER.encode(rowLine));
    },
    digest() {
      return hasher.digest('hex');
    },
  };
}

export const CHECKSUM_CONTROL_CHARS = { US, RS } as const;
