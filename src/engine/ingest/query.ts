// Read-only paged DuckDB queries for committed Parquet datasets and failure sidecars.
// Framework-free: respects castBigIntToDouble: false & castDecimalToDouble: false by formatting display values in SQL.
import {
  type AuditRecord,
  type DataMindDB,
  type DatasetRecord,
  DEFAULT_PROJECT_ID,
  type ImportSpecRecord,
  type SourceRecord,
  type VersionColumnSchema,
  type VersionRecord,
} from '../storage/db';
import { toDuckDbOpfsUri, versionParquetSegments, versionSidecarSegments } from '../storage/opfs';
import {
  type IngestDuckDb,
  type IngestDuckDbConnection,
  runWithDuckDbLock,
  sqlIdent,
  sqlStringLiteral,
} from './duckdb-types';

export interface DatasetPageResult {
  readonly rows: readonly Record<string, string | null>[];
  readonly totalRows: number;
  readonly offset: number;
  readonly limit: number;
}

export interface SidecarFailureRow {
  readonly _dm_row_id: string | null;
  readonly _dm_src_ref: string;
  readonly column_name: string;
  readonly raw_value: string | null;
  readonly target_type: string;
  readonly failure_reason: string;
}

export interface DatasetBundle {
  readonly dataset: DatasetRecord;
  readonly headVersion: VersionRecord;
  readonly versions: readonly VersionRecord[];
  readonly importSpec?: ImportSpecRecord;
  readonly source?: SourceRecord;
  readonly audits: readonly AuditRecord[];
  readonly relatedDatasets: readonly DatasetRecord[];
}

export async function loadDatasetBundle(metaDb: DataMindDB, datasetId: string): Promise<DatasetBundle | null> {
  const dataset = await metaDb.datasets.get(datasetId);
  if (!dataset) return null;

  const [versions, headVersion, audits] = await Promise.all([
    metaDb.versions.where('datasetId').equals(datasetId).sortBy('seq'),
    metaDb.versions.get(dataset.headVersionId),
    metaDb.audit.where('datasetId').equals(datasetId).reverse().sortBy('at'),
  ]);

  if (!headVersion) return null;
  const importSpec = await metaDb.importSpecs.get(headVersion.importSpecId);
  const source = importSpec ? await metaDb.sources.get(importSpec.sourceId) : undefined;
  const relatedDatasets = source
    ? (await metaDb.datasets.where('lineage').equals(source.id).toArray()).filter((d) => d.id !== datasetId)
    : [];

  return {
    dataset,
    headVersion,
    versions,
    ...(importSpec ? { importSpec } : {}),
    ...(source ? { source } : {}),
    audits,
    relatedDatasets,
  };
}

/** Formats all columns via VARCHAR in SQL so BIGINT and DECIMAL never pass through lossy JS doubles. */
export async function queryDatasetPage(params: {
  readonly engine: { readonly db: IngestDuckDb; readonly conn: IngestDuckDbConnection };
  readonly projectId?: string;
  readonly datasetId: string;
  readonly version: VersionRecord;
  readonly offset: number;
  readonly limit: number;
}): Promise<DatasetPageResult> {
  const projectId = params.projectId ?? DEFAULT_PROJECT_ID;
  const pqUri = toDuckDbOpfsUri(versionParquetSegments(projectId, params.datasetId, params.version.id));
  return runWithDuckDbLock(params.engine.db, async () => {
    await params.engine.db.registerOPFSFileName?.(pqUri);

    try {
      const selectList = params.version.schema
        .map((c: VersionColumnSchema) => {
          const q = `_dm_src.${sqlIdent(c.name)}`;
          const outName = sqlIdent(c.name);
          if (c.type === 'datetime' || c.sqlType === 'TIMESTAMP') {
            return `strftime(${q}, '%Y-%m-%d %H:%M:%S') AS ${outName}`;
          }
          return `CAST(${q} AS VARCHAR) AS ${outName}`;
        })
        .join(', ');

      const safeOffset = Math.max(0, Math.trunc(params.offset));
      const safeLimit = Math.max(1, Math.min(1000, Math.trunc(params.limit)));
      const sql = `
      SELECT ${selectList}
      FROM read_parquet(${sqlStringLiteral(pqUri)}) AS _dm_src
      ORDER BY _dm_src._dm_row_id ASC
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;
      const table = await params.engine.conn.query(sql);
      const rows = table.toArray().map((row) => {
        const raw = row.toJSON();
        const out: Record<string, string | null> = {};
        for (const col of params.version.schema) {
          const v = raw[col.name];
          out[col.name] = v === null || v === undefined ? null : String(v);
        }
        return out;
      });

      return {
        rows,
        totalRows: params.version.rowCount,
        offset: safeOffset,
        limit: safeLimit,
      };
    } finally {
      await params.engine.db.dropFile?.(pqUri).catch(() => undefined);
    }
  });
}

export async function querySidecarPage(params: {
  readonly engine: { readonly db: IngestDuckDb; readonly conn: IngestDuckDbConnection };
  readonly projectId?: string;
  readonly datasetId: string;
  readonly version: VersionRecord;
  readonly offset: number;
  readonly limit: number;
}): Promise<readonly SidecarFailureRow[]> {
  if (!params.version.sidecarPath) return [];
  const projectId = params.projectId ?? DEFAULT_PROJECT_ID;
  const scUri = toDuckDbOpfsUri(versionSidecarSegments(projectId, params.datasetId, params.version.id));
  return runWithDuckDbLock(params.engine.db, async () => {
    await params.engine.db.registerOPFSFileName?.(scUri);

    try {
      const safeOffset = Math.max(0, Math.trunc(params.offset));
      const safeLimit = Math.max(1, Math.min(500, Math.trunc(params.limit)));
      const sql = `
      SELECT
        CAST(_dm_src._dm_row_id AS VARCHAR) AS _dm_row_id,
        CAST(_dm_src._dm_src_ref AS VARCHAR) AS _dm_src_ref,
        CAST(_dm_src.column_name AS VARCHAR) AS column_name,
        CAST(_dm_src.raw_value AS VARCHAR) AS raw_value,
        CAST(_dm_src.target_type AS VARCHAR) AS target_type,
        CAST(_dm_src.failure_reason AS VARCHAR) AS failure_reason
      FROM read_parquet(${sqlStringLiteral(scUri)}) AS _dm_src
      ORDER BY _dm_src._dm_row_id ASC NULLS LAST, _dm_src._dm_src_ref ASC
      LIMIT ${safeLimit} OFFSET ${safeOffset}
    `;
      const table = await params.engine.conn.query(sql);
      return table.toArray().map((row) => {
        const r = row.toJSON();
        return {
          _dm_row_id: r._dm_row_id === null || r._dm_row_id === undefined ? null : String(r._dm_row_id),
          _dm_src_ref: String(r._dm_src_ref ?? ''),
          column_name: String(r.column_name ?? ''),
          raw_value: r.raw_value === null || r.raw_value === undefined ? null : String(r.raw_value),
          target_type: String(r.target_type ?? ''),
          failure_reason: String(r.failure_reason ?? ''),
        };
      });
    } finally {
      await params.engine.db.dropFile?.(scUri).catch(() => undefined);
    }
  });
}
