// Pure SQL compilers for DuckDB CSV staging, sniff_csv cross-check, typed projection,
// cast-failure capture, and _dm_row_id integrity checks (ADR-016, DATA_INTEGRITY §3-5, §12).
import { toDuckDbColumnType } from './checksum';
import { sqlIdent, sqlStringLiteral } from './duckdb-types';
import type { CsvDialect, ImportColumnSpec, ImportSpec } from './specs';

export interface DuckDbSniffRow {
  readonly Delimiter?: string;
  readonly Quote?: string;
  readonly Escape?: string;
  readonly HasHeader?: boolean;
  readonly SkipRows?: number | bigint;
}

export function buildSniffCsvSql(sourceUri: string): string {
  return `SELECT Delimiter, Quote, Escape, HasHeader, SkipRows FROM sniff_csv(${sqlStringLiteral(sourceUri)}, sample_size = 20480)`;
}

/**
 * Compiles SQL to read a UTF-8 CSV/TSV/TXT into an all-VARCHAR staging table `stg_raw`
 * while preserving source file line numbers (`_dm_file_row`) and syntax/ragged rejects (`stg_rejects`).
 */
export function buildCsvStageSql(sourceUri: string, dialect: CsvDialect, sourceColumnCount: number): string {
  const skipLines = dialect.hasHeader ? dialect.headerRowIndex + 1 : dialect.leadingSkipRows;
  const colDefs: string[] = [];
  for (let i = 0; i < sourceColumnCount; i++) {
    colDefs.push(`${sqlStringLiteral(`src_${i}`)}: 'VARCHAR'`);
  }
  const columnsStruct = `{${colDefs.join(', ')}}`;
  const quoteArg = dialect.quote.length > 0 ? sqlStringLiteral(dialect.quote) : `''`;
  const escapeArg = dialect.escape.length > 0 ? sqlStringLiteral(dialect.escape) : quoteArg;

  return `
    CREATE OR REPLACE TEMP TABLE stg_raw AS
    SELECT
      CAST(row_number() OVER () AS BIGINT) AS _dm_file_row,
      *
    FROM read_csv(
      ${sqlStringLiteral(sourceUri)},
      delim = ${sqlStringLiteral(dialect.delimiter)},
      quote = ${quoteArg},
      escape = ${escapeArg},
      header = false,
      skip = ${skipLines},
      auto_detect = false,
      columns = ${columnsStruct},
      all_varchar = true,
      null_padding = false,
      ignore_errors = true,
      store_rejects = true,
      rejects_table = 'stg_rejects',
      strict_mode = false
    );
  `;
}

function escapeSqlRegexChar(ch: string): string {
  if (!ch) return '';
  if (/[.*+?^${}()|[\]\\]/.test(ch)) return `\\${ch}`;
  return ch;
}

function buildNormalizedTokenExpr(rawRef: string, spec: ImportSpec, trimValue: boolean): string {
  const trimmedRef = `trim(${rawRef})`;
  const valueExpr = trimValue ? trimmedRef : rawRef;
  if (!spec.applyNullTokens || spec.nullTokens.length === 0) {
    return `CASE WHEN ${rawRef} IS NULL THEN NULL ELSE ${valueExpr} END`;
  }
  const tokens = spec.nullTokens.map(sqlStringLiteral).join(', ');
  return `CASE WHEN ${rawRef} IS NULL OR ${trimmedRef} IN (${tokens}) THEN NULL ELSE ${valueExpr} END`;
}

function buildNumberPreprocessExpr(tokenRef: string, col: ImportColumnSpec): string {
  let expr = tokenRef;
  if (col.parse.negativeParentheses) {
    expr = `(CASE WHEN starts_with(${expr}, '(') AND ends_with(${expr}, ')') THEN '-' || trim(substr(${expr}, 2, length(${expr}) - 2)) ELSE ${expr} END)`;
  }
  if (col.parse.currencySymbol) {
    expr = `trim(replace(${expr}, ${sqlStringLiteral(col.parse.currencySymbol)}, ''))`;
  }
  // Remove spaces immediately following unary sign (e.g. "- $100" -> "-100")
  expr = `regexp_replace(${expr}, '^([+-])\\s+', '\\1')`;
  if (col.parse.thousandsSeparator === ' ') {
    // Allow internal spaces when space is the configured thousands separator.
    expr = `trim(${expr})`;
  }
  return expr;
}

function buildNumericValidationAndCanonicalExpr(cleanedNumRef: string, col: ImportColumnSpec): string {
  const decSep = escapeSqlRegexChar(col.parse.decimalSeparator);
  const thouSep = col.parse.thousandsSeparator;
  const escapedThou = escapeSqlRegexChar(thouSep);

  // Strip trailing '%' only when isPercent is enabled (divide by 100 handled by caller).
  const stripped = col.parse.isPercent
    ? `(CASE WHEN ends_with(${cleanedNumRef}, '%') THEN trim(substr(${cleanedNumRef}, 1, length(${cleanedNumRef}) - 1)) ELSE ${cleanedNumRef} END)`
    : cleanedNumRef;

  const plainRegex = `^[+-]?(\\d+(${decSep}\\d+)?|\\d+(\\.\\d+)?[eE][+-]?\\d+)$`;
  const groupedRegex = thouSep ? `^[+-]?\\d{1,3}(${escapedThou}\\d{3})+(${decSep}\\d+)?$` : null;

  let replaced = stripped;
  if (thouSep) {
    replaced = `replace(${replaced}, ${sqlStringLiteral(col.parse.thousandsSeparator)}, '')`;
  }
  if (col.parse.decimalSeparator === ',') {
    replaced = `replace(${replaced}, ',', '.')`;
  }

  // Only allow stripping thousands separators when grouping matches strict 3-digit groups
  // so misplaced comma decimals like '12,50' in a US column fail TRY_CAST instead of becoming 1250.
  if (groupedRegex) {
    return `(CASE WHEN regexp_matches(${stripped}, ${sqlStringLiteral(groupedRegex)}) OR regexp_matches(${stripped}, ${sqlStringLiteral(plainRegex)}) THEN ${replaced} ELSE NULL END)`;
  }
  return `(CASE WHEN regexp_matches(${stripped}, ${sqlStringLiteral(plainRegex)}) THEN ${replaced} ELSE NULL END)`;
}

function buildTypedCastExpr(tokenRef: string, col: ImportColumnSpec): string {
  switch (col.type) {
    case 'integer': {
      const pre = buildNumberPreprocessExpr(tokenRef, col);
      const canonical = buildNumericValidationAndCanonicalExpr(pre, col);
      return `TRY_CAST(${canonical} AS BIGINT)`;
    }
    case 'decimal': {
      const scale = Math.max(0, Math.min(18, col.decimalScale ?? 4));
      const pre = buildNumberPreprocessExpr(tokenRef, col);
      const canonical = buildNumericValidationAndCanonicalExpr(pre, col);
      if (col.parse.isPercent) {
        const innerScale = Math.min(18, scale + 2);
        return `CASE WHEN ends_with(${pre}, '%') THEN CAST(TRY_CAST(${canonical} AS DECIMAL(34, ${scale})) / 100 AS DECIMAL(38, ${innerScale})) ELSE TRY_CAST(${canonical} AS DECIMAL(38, ${scale})) END`;
      }
      return `TRY_CAST(${canonical} AS DECIMAL(38, ${scale}))`;
    }
    case 'boolean': {
      return `(CASE lower(${tokenRef}) WHEN 'true' THEN TRUE WHEN 't' THEN TRUE WHEN 'yes' THEN TRUE WHEN 'y' THEN TRUE WHEN '1' THEN TRUE WHEN 'false' THEN FALSE WHEN 'f' THEN FALSE WHEN 'no' THEN FALSE WHEN 'n' THEN FALSE WHEN '0' THEN FALSE ELSE NULL END)`;
    }
    case 'date': {
      const fmt = col.parse.dateFormat;
      if (fmt) {
        return `CAST(try_strptime(${tokenRef}, ${sqlStringLiteral(fmt)}) AS DATE)`;
      }
      return `COALESCE(TRY_CAST(${tokenRef} AS DATE), CAST(try_strptime(${tokenRef}, '%Y-%m-%d') AS DATE))`;
    }
    case 'datetime': {
      const fmt = col.parse.dateFormat;
      if (fmt && fmt !== '%Y-%m-%d %H:%M:%S') {
        return `try_strptime(${tokenRef}, ${sqlStringLiteral(fmt)})`;
      }
      return `COALESCE(try_strptime(${tokenRef}, '%Y-%m-%d %H:%M:%S'), try_strptime(${tokenRef}, '%Y-%m-%dT%H:%M:%S'), try_strptime(${tokenRef}, '%Y-%m-%d %H:%M:%S.%f'), TRY_CAST(${tokenRef} AS TIMESTAMP))`;
    }
    default:
      return tokenRef;
  }
}

export interface CompiledImportProjectionSql {
  readonly createProjectedSql: string;
  readonly createSidecarSql: string;
  readonly castFailureCountsSql: string;
  readonly rowIdCheckSql: string;
  readonly finalColumns: readonly { readonly name: string; readonly duckdbType: string }[];
}

export function compileImportProjectionSql(
  spec: ImportSpec,
  sourceMode: 'csv' | 'excel-arrow',
  srcRefKind: 'line' | 'record' | 'cell',
  includeRejectsTable = true,
): CompiledImportProjectionSql {
  const rowIdSelect =
    sourceMode === 'csv'
      ? 'CAST(row_number() OVER (ORDER BY _dm_file_row ASC) AS BIGINT) AS _dm_row_id'
      : 'CAST(_dm_row_id AS BIGINT) AS _dm_row_id';

  const srcRefSelect =
    sourceMode === 'csv'
      ? `(${sqlStringLiteral(`${srcRefKind}:`)} || CAST(_dm_file_row AS VARCHAR)) AS _dm_src_ref`
      : 'CAST(_dm_src_ref AS VARCHAR) AS _dm_src_ref';

  const selectCols: string[] = [rowIdSelect, srcRefSelect];
  const finalColumns: Array<{ name: string; duckdbType: string }> = [
    { name: '_dm_row_id', duckdbType: 'BIGINT' },
    { name: '_dm_src_ref', duckdbType: 'VARCHAR' },
  ];

  const failureSelects: string[] = [];

  for (let i = 0; i < spec.columns.length; i++) {
    const col = spec.columns[i];
    if (!col) continue;
    const rawCol = sourceMode === 'csv' ? sqlIdent(`src_${col.sourceIndex}`) : sqlIdent(`raw_${i}`);
    const normExpr = buildNormalizedTokenExpr(rawCol, spec, col.type !== 'text');
    const castExpr = buildTypedCastExpr(normExpr, col);
    const colSqlType =
      col.type === 'decimal' && col.parse.isPercent
        ? toDuckDbColumnType('decimal', Math.min(18, (col.decimalScale ?? 4) + 2))
        : toDuckDbColumnType(col.type, col.decimalScale ?? 4);

    // Explicitly cast DECIMAL target when percent division wasn't already at final scale, or keep uniform type.
    const typedSelectExpr = col.type === 'text' ? normExpr : `CAST(${castExpr} AS ${colSqlType})`;

    selectCols.push(`${typedSelectExpr} AS ${sqlIdent(col.name)}`);
    finalColumns.push({ name: col.name, duckdbType: colSqlType });

    if (col.type !== 'text') {
      failureSelects.push(`
        SELECT
          ${sourceMode === 'csv' ? 'CAST(row_number() OVER (ORDER BY _dm_file_row ASC) AS BIGINT)' : 'CAST(_dm_row_id AS BIGINT)'} AS _dm_row_id,
          ${sourceMode === 'csv' ? `(${sqlStringLiteral(`${srcRefKind}:`)} || CAST(_dm_file_row AS VARCHAR))` : 'CAST(_dm_src_ref AS VARCHAR)'} AS _dm_src_ref,
          ${sqlStringLiteral(col.name)} AS column_name,
          CAST(${rawCol} AS VARCHAR) AS raw_value,
          ${sqlStringLiteral(colSqlType)} AS target_type,
          ${sqlStringLiteral(`Failed to parse as ${col.type}`)} AS failure_reason
        FROM stg_raw
        WHERE (${normExpr}) IS NOT NULL AND (${castExpr}) IS NULL
      `);
    }
  }

  const orderBy = sourceMode === 'csv' ? 'ORDER BY _dm_file_row ASC' : 'ORDER BY 1 ASC';
  const createProjectedSql = `
    CREATE OR REPLACE TEMP TABLE stg_projected AS
    SELECT
      ${selectCols.join(',\n      ')}
    FROM stg_raw
    ${orderBy};
  `;

  const sidecarParts: string[] = [...failureSelects];
  if (sourceMode === 'csv' && includeRejectsTable) {
    // Group per physical line because DuckDB emits one reject entry per missing column on short rows.
    sidecarParts.push(`
      SELECT
        CAST(NULL AS BIGINT) AS _dm_row_id,
        ('line:' || CAST(line AS VARCHAR)) AS _dm_src_ref,
        '_row' AS column_name,
        CAST(any_value(csv_line) AS VARCHAR) AS raw_value,
        'csv_row' AS target_type,
        CAST(string_agg(DISTINCT error_message, '; ' ORDER BY error_message) AS VARCHAR) AS failure_reason
      FROM stg_rejects
      GROUP BY scan_id, file_id, line
    `);
  }

  const createSidecarSql =
    sidecarParts.length > 0
      ? `CREATE OR REPLACE TEMP TABLE stg_sidecar AS ${sidecarParts.join('\nUNION ALL\n')};`
      : `CREATE OR REPLACE TEMP TABLE stg_sidecar (
          _dm_row_id BIGINT,
          _dm_src_ref VARCHAR,
          column_name VARCHAR,
          raw_value VARCHAR,
          target_type VARCHAR,
          failure_reason VARCHAR
        );`;

  const castFailureCountsSql = `
    SELECT column_name, CAST(count(*) AS BIGINT) AS cnt
    FROM stg_sidecar
    GROUP BY column_name
  `;

  const rowIdCheckSql = `
    SELECT
      CAST(count(*) AS BIGINT) AS total_rows,
      CAST(count(DISTINCT _dm_row_id) AS BIGINT) AS distinct_ids,
      CAST(min(_dm_row_id) AS BIGINT) AS min_id,
      CAST(max(_dm_row_id) AS BIGINT) AS max_id,
      CAST(sum(CASE WHEN _dm_row_id IS NULL THEN 1 ELSE 0 END) AS BIGINT) AS null_ids
    FROM stg_projected
  `;

  return {
    createProjectedSql,
    createSidecarSql,
    castFailureCountsSql,
    rowIdCheckSql,
    finalColumns,
  };
}
