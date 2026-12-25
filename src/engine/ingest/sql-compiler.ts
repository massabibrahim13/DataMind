// Pure SQL compilers for DuckDB CSV staging, sniff_csv cross-check, typed projection,
// cast-failure capture, and _dm_row_id integrity checks (ADR-016, DATA_INTEGRITY §3-5, §12).
import { toDuckDbColumnType } from './checksum';
import { type IngestDuckDbConnection, sqlIdent, sqlStringLiteral } from './duckdb-types';
import type { CsvDialect, ImportColumnSpec, ImportSpec } from './specs';

export const PROJECTION_SLICE_SIZE = 200;
export const SIDECAR_UNION_BATCH_SIZE = 40;
export const SIDECAR_PREFILTER_THRESHOLD = 40;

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
 * while preserving source file record order (`_dm_file_row`) and syntax/ragged rejects (`stg_rejects`).
 * Always runs with `strict_mode = true` and an explicit `rejects_scan = 'stg_reject_scans'` table
 * so extra-column ragged rows are never truncated silently (FR-ING-018) and repeated imports never
 * collide on DuckDB's default `reject_scans` table name.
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
  // When mixed line endings were normalized outside quotes to LF during UTF-8 staging, pin `new_line = '\n'`
  // so embedded `\r\n` inside quoted strings never misleads DuckDB's auto-detected newline state machine.
  const newLineOption = dialect.lineEnding === 'mixed' ? `\n      new_line = '\\n',` : '';

  return `
    DROP TABLE IF EXISTS stg_rejects;
    DROP TABLE IF EXISTS stg_reject_scans;
    CREATE OR REPLACE TEMP TABLE stg_raw AS
    SELECT
      CAST(row_number() OVER () AS BIGINT) AS _dm_file_row,
      *
    FROM read_csv(
      ${sqlStringLiteral(sourceUri)},
      delim = ${sqlStringLiteral(dialect.delimiter)},
      quote = ${quoteArg},
      escape = ${escapeArg},${newLineOption}
      header = false,
      skip = ${skipLines},
      auto_detect = false,
      columns = ${columnsStruct},
      all_varchar = true,
      max_line_size = 16777216,
      null_padding = false,
      ignore_errors = true,
      store_rejects = true,
      rejects_table = 'stg_rejects',
      rejects_scan = 'stg_reject_scans',
      strict_mode = true
    );
  `;
}

function buildNormalizedTokenExpr(rawRef: string, spec: ImportSpec, trimValue: boolean): string {
  const trimmedRef = `trim(${rawRef})`;
  const valueExpr = trimValue ? trimmedRef : rawRef;
  if (!spec.applyNullTokens || spec.nullTokens.length === 0) {
    return `CASE WHEN ${rawRef} IS NULL THEN NULL ELSE ${valueExpr} END`;
  }
  const tokens = spec.nullTokens.map(sqlStringLiteral).join(', ');
  // Use `list_contains` instead of `IN (...)` to avoid DuckDB 1.4.3's InClauseRewriter 3.1 GiB OOM on wide tables (>=500 cols).
  return `CASE WHEN ${rawRef} IS NULL OR list_contains([${tokens}], ${trimmedRef}) THEN NULL ELSE ${valueExpr} END`;
}

function buildNotGenuineNullPredicate(rawRef: string, spec: ImportSpec): string {
  if (!spec.applyNullTokens || spec.nullTokens.length === 0) {
    return `${rawRef} IS NOT NULL`;
  }
  const tokens = spec.nullTokens.map(sqlStringLiteral).join(', ');
  return `(${rawRef} IS NOT NULL AND NOT list_contains([${tokens}], trim(${rawRef})))`;
}

function buildNumberPreprocessExpr(tokenRef: string, col: ImportColumnSpec): string {
  let expr = tokenRef;
  if (col.parse.negativeParentheses) {
    expr = `(CASE WHEN starts_with(${expr}, '(') AND ends_with(${expr}, ')') THEN '-' || trim(substr(${expr}, 2, length(${expr}) - 2)) ELSE ${expr} END)`;
  }
  if (col.parse.currencySymbol) {
    expr = `trim(replace(${expr}, ${sqlStringLiteral(col.parse.currencySymbol)}, ''))`;
    // Remove spaces immediately following unary sign (e.g. "- $100" -> "-100")
    expr = `regexp_replace(${expr}, '^([+-])\\s+', '\\1')`;
  }
  if (col.parse.thousandsSeparator === ' ') {
    // Allow internal spaces when space is the configured thousands separator.
    expr = `trim(${expr})`;
  }
  return expr;
}

function buildNumericValidationAndCanonicalExpr(cleanedNumRef: string, col: ImportColumnSpec): string {
  const thouSep = col.parse.thousandsSeparator;
  const decSep = col.parse.decimalSeparator;

  // Strip trailing '%' only when isPercent is enabled (divide by 100 handled by caller).
  const stripped = col.parse.isPercent
    ? `(CASE WHEN ends_with(${cleanedNumRef}, '%') THEN trim(substr(${cleanedNumRef}, 1, length(${cleanedNumRef}) - 1)) ELSE ${cleanedNumRef} END)`
    : cleanedNumRef;

  const escapeRe = (ch: string) => (/[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch);
  const escDec = escapeRe(decSep);
  const escThou = escapeRe(thouSep);
  const bodyPattern = thouSep
    ? `(\\d{1,3}(${escThou}\\d{3})+(${escDec}\\d+)?|\\d+(${escDec}\\d+)?|\\d+(\\.\\d+)?[eE][+-]?\\d+)`
    : `(\\d+(${escDec}\\d+)?|\\d+(\\.\\d+)?[eE][+-]?\\d+)`;
  const combinedRegex = `^[+-]?${bodyPattern}$`;

  let replaced = stripped;
  if (thouSep) {
    replaced = `replace(${replaced}, ${sqlStringLiteral(thouSep)}, '')`;
  }
  if (decSep === ',') {
    replaced = `replace(${replaced}, ',', '.')`;
  }

  // Uniform strict validation across ALL column widths (1 to 5,000+): enforces strict 3-digit
  // thousands grouping (so misplaced comma decimals like '12,50' fail instead of becoming 1250)
  // and rejects non-finite tokens ('inf', 'NaN') and underscore separators ('1_000').
  return `(CASE WHEN regexp_matches(${stripped}, ${sqlStringLiteral(combinedRegex)}) THEN ${replaced} ELSE NULL END)`;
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

interface TypedColumnDescriptor {
  readonly colIndex: number;
  readonly colName: string;
  readonly colIdent: string;
  readonly rawIdent: string;
  readonly colSqlType: string;
  readonly colLogicalType: string;
}

export interface CompiledImportProjectionSql {
  readonly createProjectedSql: string;
  readonly createProjectedStatements: readonly string[];
  readonly projectionSliceTables: readonly string[];
  readonly initSidecarSql: string;
  readonly insertCsvRejectsSidecarSql?: string;
  readonly createSidecarSql: string;
  readonly createSidecarStatements: readonly string[];
  readonly typedColumnCount: number;
  buildSidecarInsertStatementsForColumns(candidateColIndices?: readonly number[]): readonly string[];
  readonly nullCountQueries: ReadonlyArray<{
    readonly sql: string;
    readonly colIndices: readonly number[];
  }>;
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

  const orderBy = sourceMode === 'csv' ? 'ORDER BY _dm_file_row ASC' : 'ORDER BY _dm_row_id ASC';

  const finalColumns: Array<{ name: string; duckdbType: string }> = [
    { name: '_dm_row_id', duckdbType: 'BIGINT' },
    { name: '_dm_src_ref', duckdbType: 'VARCHAR' },
  ];

  const perColInnerExpr: string[] = [];
  const perColOuterExpr: string[] = [];
  const perColIdent: string[] = [];
  const typedCols: TypedColumnDescriptor[] = [];

  for (let i = 0; i < spec.columns.length; i++) {
    const col = spec.columns[i];
    if (!col) continue;
    const rawCol = sourceMode === 'csv' ? sqlIdent(`src_${col.sourceIndex}`) : sqlIdent(`raw_${i}`);
    const normExpr = buildNormalizedTokenExpr(rawCol, spec, col.type !== 'text');
    const tokAlias = `_dm_t_${i}`;
    perColInnerExpr.push(`${normExpr} AS ${tokAlias}`);

    const castExprOnAlias = buildTypedCastExpr(tokAlias, col);
    const colSqlType =
      col.type === 'decimal' && col.parse.isPercent
        ? toDuckDbColumnType('decimal', Math.min(18, (col.decimalScale ?? 4) + 2))
        : toDuckDbColumnType(col.type, col.decimalScale ?? 4);

    const typedSelectExpr = col.type === 'text' ? tokAlias : `CAST(${castExprOnAlias} AS ${colSqlType})`;
    const colIdent = sqlIdent(col.name);

    perColOuterExpr.push(`${typedSelectExpr} AS ${colIdent}`);
    perColIdent.push(colIdent);
    finalColumns.push({ name: col.name, duckdbType: colSqlType });

    if (col.type !== 'text') {
      typedCols.push({
        colIndex: i,
        colName: col.name,
        colIdent,
        rawIdent: rawCol,
        colSqlType,
        colLogicalType: col.type,
      });
    }
  }

  const createProjectedStatements: string[] = [];
  const projectionSliceTables: string[] = [];

  if (spec.columns.length <= PROJECTION_SLICE_SIZE) {
    const innerCols = [rowIdSelect, srcRefSelect, ...perColInnerExpr];
    const outerCols = ['_dm_row_id', '_dm_src_ref', ...perColOuterExpr];
    createProjectedStatements.push(`
      CREATE OR REPLACE TEMP TABLE stg_projected AS
      SELECT
        ${outerCols.join(',\n        ')}
      FROM (
        SELECT
          ${innerCols.join(',\n          ')}
        FROM stg_raw
        ${orderBy}
      ) AS _dm_tok;
    `);
  } else {
    // Bounded 200-column horizontal slices joined explicitly on `_dm_row_id` so DuckDB's expression
    // optimizer scales O(M) instead of O(M^2) and never holds >200 RE2 automata simultaneously.
    const joinSelectCols: string[] = ['_dm_proj_0._dm_row_id', '_dm_proj_0._dm_src_ref'];
    for (let start = 0; start < spec.columns.length; start += PROJECTION_SLICE_SIZE) {
      const end = Math.min(spec.columns.length, start + PROJECTION_SLICE_SIZE);
      const sliceIdx = projectionSliceTables.length;
      const sliceTable = `_dm_proj_${sliceIdx}`;
      projectionSliceTables.push(sliceTable);

      const innerSlice =
        sliceIdx === 0
          ? [rowIdSelect, srcRefSelect, ...perColInnerExpr.slice(start, end)]
          : [rowIdSelect, ...perColInnerExpr.slice(start, end)];
      const outerSlice =
        sliceIdx === 0
          ? ['_dm_row_id', '_dm_src_ref', ...perColOuterExpr.slice(start, end)]
          : ['_dm_row_id', ...perColOuterExpr.slice(start, end)];

      createProjectedStatements.push(`
        CREATE OR REPLACE TEMP TABLE ${sliceTable} AS
        SELECT
          ${outerSlice.join(',\n          ')}
        FROM (
          SELECT
            ${innerSlice.join(',\n            ')}
          FROM stg_raw
          ${orderBy}
        ) AS _dm_tok_${sliceIdx};
      `);

      for (let i = start; i < end; i++) {
        const cIdent = perColIdent[i];
        if (cIdent) joinSelectCols.push(`${sliceTable}.${cIdent}`);
      }
    }

    const explicitJoins = projectionSliceTables
      .slice(1)
      .map((tbl) => `INNER JOIN ${tbl} ON _dm_proj_0._dm_row_id = ${tbl}._dm_row_id`)
      .join('\n      ');

    createProjectedStatements.push(`
      CREATE OR REPLACE TEMP TABLE stg_projected AS
      SELECT
        ${joinSelectCols.join(',\n        ')}
      FROM _dm_proj_0
      ${explicitJoins}
      ORDER BY _dm_proj_0._dm_row_id ASC;
    `);

    for (const tbl of projectionSliceTables) {
      createProjectedStatements.push(`DROP TABLE IF EXISTS ${tbl};`);
    }
  }

  const createProjectedSql = createProjectedStatements.join('\n');

  const initSidecarSql = `
    CREATE OR REPLACE TEMP TABLE stg_sidecar (
      _dm_row_id BIGINT,
      _dm_src_ref VARCHAR,
      column_name VARCHAR,
      raw_value VARCHAR,
      target_type VARCHAR,
      failure_reason VARCHAR
    );`;

  const insertCsvRejectsSidecarSql =
    sourceMode === 'csv' && includeRejectsTable
      ? `
    INSERT INTO stg_sidecar
    SELECT
      CAST(NULL AS BIGINT) AS _dm_row_id,
      ('line:' || CAST(line AS VARCHAR)) AS _dm_src_ref,
      '_row' AS column_name,
      CAST(any_value(csv_line) AS VARCHAR) AS raw_value,
      'csv_row' AS target_type,
      CAST(string_agg(DISTINCT error_message, '; ' ORDER BY error_message) AS VARCHAR) AS failure_reason
    FROM stg_rejects
    GROUP BY scan_id, file_id, line;`
      : undefined;

  const typedColByIndex = new Map<number, TypedColumnDescriptor>(typedCols.map((tc) => [tc.colIndex, tc]));

  function buildSidecarInsertStatementsForColumns(candidateColIndices?: readonly number[]): readonly string[] {
    const selected: TypedColumnDescriptor[] =
      candidateColIndices === undefined
        ? typedCols
        : candidateColIndices
            .map((idx) => typedColByIndex.get(idx))
            .filter((tc): tc is TypedColumnDescriptor => tc !== undefined);

    const stmts: string[] = [];
    for (let start = 0; start < selected.length; start += SIDECAR_UNION_BATCH_SIZE) {
      const batch = selected.slice(start, start + SIDECAR_UNION_BATCH_SIZE);
      const uniqueRawCols = Array.from(new Set(batch.map((tc) => tc.rawIdent)));
      const rawCteSelectCols = [
        sourceMode === 'csv'
          ? 'CAST(row_number() OVER (ORDER BY _dm_file_row ASC) AS BIGINT) AS _dm_row_id'
          : 'CAST(_dm_row_id AS BIGINT) AS _dm_row_id',
        ...uniqueRawCols,
      ];

      const branches = batch.map((tc) => {
        const notNullPred = buildNotGenuineNullPredicate(`r.${tc.rawIdent}`, spec);
        return `
          SELECT
            p._dm_row_id AS _dm_row_id,
            p._dm_src_ref AS _dm_src_ref,
            ${sqlStringLiteral(tc.colName)} AS column_name,
            CAST(r.${tc.rawIdent} AS VARCHAR) AS raw_value,
            ${sqlStringLiteral(tc.colSqlType)} AS target_type,
            ${sqlStringLiteral(`Failed to parse as ${tc.colLogicalType}`)} AS failure_reason
          FROM stg_projected AS p
          INNER JOIN _dm_raw_batch AS r ON p._dm_row_id = r._dm_row_id
          WHERE p.${tc.colIdent} IS NULL AND ${notNullPred}`;
      });

      stmts.push(`
        INSERT INTO stg_sidecar
        SELECT * FROM (
          WITH _dm_raw_batch AS (
            SELECT ${rawCteSelectCols.join(', ')}
            FROM stg_raw
          )
          ${branches.join('\n          UNION ALL\n')}
        );`);
    }
    return stmts;
  }

  const nullCountQueries: Array<{ sql: string; colIndices: readonly number[] }> = [];
  for (let start = 0; start < typedCols.length; start += PROJECTION_SLICE_SIZE) {
    const slice = typedCols.slice(start, start + PROJECTION_SLICE_SIZE);
    const exprs = slice.map(
      (tc) => `CAST(count(*) - count(${tc.colIdent}) AS BIGINT) AS ${sqlIdent(`n_${tc.colIndex}`)}`,
    );
    nullCountQueries.push({
      sql: `SELECT ${exprs.join(', ')} FROM stg_projected`,
      colIndices: slice.map((tc) => tc.colIndex),
    });
  }

  const createSidecarStatements: string[] = [
    initSidecarSql,
    ...(insertCsvRejectsSidecarSql ? [insertCsvRejectsSidecarSql] : []),
    ...buildSidecarInsertStatementsForColumns(),
  ];
  const createSidecarSql = createSidecarStatements.join('\n');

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
    createProjectedStatements,
    projectionSliceTables,
    initSidecarSql,
    ...(insertCsvRejectsSidecarSql ? { insertCsvRejectsSidecarSql } : {}),
    createSidecarSql,
    createSidecarStatements,
    typedColumnCount: typedCols.length,
    buildSidecarInsertStatementsForColumns,
    nullCountQueries,
    castFailureCountsSql,
    rowIdCheckSql,
    finalColumns,
  };
}

/**
 * Materializes `stg_sidecar` from `stg_projected` + `stg_raw` (+ `stg_rejects` when present).
 * On wide schemas (> 40 typed columns), first inspects per-column NULL counts on `stg_projected`
 * so `stg_raw` is only joined for columns that actually contain at least one NULL cell.
 */
export async function materializeImportSidecar(
  conn: IngestDuckDbConnection,
  compiled: CompiledImportProjectionSql,
): Promise<void> {
  if (compiled.typedColumnCount <= SIDECAR_PREFILTER_THRESHOLD) {
    for (const stmt of compiled.createSidecarStatements) {
      await conn.query(stmt);
    }
    return;
  }

  await conn.query(compiled.initSidecarSql);
  if (compiled.insertCsvRejectsSidecarSql) {
    await conn.query(compiled.insertCsvRejectsSidecarSql);
  }

  const colsWithNulls: number[] = [];
  for (const check of compiled.nullCountQueries) {
    const row = (await conn.query(check.sql)).toArray()[0]?.toJSON() ?? {};
    for (const colIdx of check.colIndices) {
      const rawVal = row[`n_${colIdx}`];
      const count = typeof rawVal === 'bigint' ? Number(rawVal) : Number(rawVal ?? 0);
      if (count > 0) {
        colsWithNulls.push(colIdx);
      }
    }
  }

  if (colsWithNulls.length > 0) {
    const stmts = compiled.buildSidecarInsertStatementsForColumns(colsWithNulls);
    for (const stmt of stmts) {
      await conn.query(stmt);
    }
  }
}
