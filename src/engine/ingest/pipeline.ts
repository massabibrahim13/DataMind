// Orchestrates DuckDB ingestion, typed projection, failure sidecar materialization,
// `dm-rowsha256-v1` hashing, atomic OPFS+Dexie commit, replay, and version verification.
// Framework-free: works in browser OPFS mode and with injected test workers/engines.
import type { IngestWorkerSession } from '../../workers/ingest-client';
import { commitImport } from '../storage/commit';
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
import type { WriterLockController } from '../storage/lock';
import {
  ensureDirectory,
  getFileHandleAt,
  removeOpfsEntry,
  sourceOriginalSegments,
  tmpFileSegments,
  toDuckDbOpfsUri,
  toOpfsPath,
  versionParquetSegments,
} from '../storage/opfs';
import {
  buildCanonicalRowsSql,
  type ChecksumColumnDef,
  createStreamingRowChecksum,
  ROW_CHECKSUM_FORMAT,
  schemaToChecksumColumns,
} from './checksum';
import { type IngestDuckDb, type IngestDuckDbConnection, runWithDuckDbLock, sqlStringLiteral } from './duckdb-types';
import { createQuotaExceededError, IngestError, isQuotaExceededError } from './errors';
import { type FileFormat, type ImportSpec, ImportSpecSchema, type ImportWarning, type SizeTier } from './specs';
import {
  buildCsvStageSql,
  buildSniffCsvSql,
  compileImportProjectionSql,
  type DuckDbSniffRow,
  materializeImportSidecar,
} from './sql-compiler';

export interface EngineInstance {
  readonly db: IngestDuckDb;
  readonly conn: IngestDuckDbConnection;
  readonly duckdbVersion: string;
}

export interface ExecuteImportParams {
  readonly projectId?: string;
  readonly metaDb: DataMindDB;
  readonly root: FileSystemDirectoryHandle;
  readonly engine: EngineInstance;
  readonly worker: IngestWorkerSession;
  readonly spec: ImportSpec;
  readonly tier: SizeTier;
  readonly newSource?: {
    readonly id: string;
    readonly fileName: string;
    readonly byteSize: number;
    readonly sha256: string;
    readonly detectedFormat: FileFormat;
    readonly tmpOriginalSegments: readonly string[];
  };
  readonly existingSourceId?: string;
  readonly reportWarnings?: readonly ImportWarning[];
  readonly srcRefKind?: 'line' | 'record' | 'cell';
  readonly lockController?: WriterLockController;
  readonly appVersion?: string;
  readonly datasetId?: string;
  readonly versionId?: string;
  readonly auditId?: string;
  readonly isSample?: boolean;
  readonly sampleLabel?: string;
  readonly now?: string;
}

export interface ExecuteImportResult {
  readonly dataset: DatasetRecord;
  readonly version: VersionRecord;
  readonly source: SourceRecord | undefined;
  readonly importSpec: ImportSpecRecord;
  readonly warnings: readonly ImportWarning[];
}

export interface ReplayResult {
  readonly matched: boolean;
  readonly sourceSha256Matched: boolean;
  readonly expectedChecksum: string;
  readonly replayChecksum: string;
  readonly expectedRowCount: number;
  readonly replayRowCount: number;
  readonly expectedColumnCount: number;
  readonly replayColumnCount: number;
  readonly expectedRejectCount: number;
  readonly replayRejectCount: number;
  readonly expectedCastFailureCount: number;
  readonly replayCastFailureCount: number;
}

export interface VerifyIntegrityResult {
  readonly verified: boolean;
  readonly sourceIntact: boolean | null;
  readonly parquetChecksumMatched: boolean;
  readonly expectedChecksum: string;
  readonly actualChecksum: string;
  readonly checkedAt: string;
}

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function opfsPathToSegments(opfsPath: string): string[] {
  return opfsPath.split('/').filter((seg) => seg.length > 0);
}

function toBigIntCount(val: unknown): bigint {
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number' && Number.isFinite(val)) return BigInt(Math.trunc(val));
  if (typeof val === 'string' && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return 0n;
}

async function computeTableChecksum(
  conn: IngestDuckDbConnection,
  tableSql: string,
  cols: readonly ChecksumColumnDef[],
): Promise<string> {
  const sql = buildCanonicalRowsSql(tableSql, cols);
  const hasher = await createStreamingRowChecksum(cols);

  if (conn.send) {
    const stream = await conn.send(sql);
    for await (const batch of stream) {
      const vec = batch.getChild('_dm_row_str');
      for (let i = 0; i < batch.numRows; i++) {
        hasher.appendRowLine(String(vec?.get(i) ?? ''));
      }
    }
    return hasher.digest();
  }

  const tbl = await conn.query(sql);
  const vec = tbl.getChild('_dm_row_str');
  for (let i = 0; i < tbl.numRows; i++) {
    hasher.appendRowLine(String(vec?.get(i) ?? ''));
  }
  return hasher.digest();
}

async function cleanupStagingTables(
  conn: IngestDuckDbConnection,
  extraTempTables: readonly string[] = [],
): Promise<void> {
  const dropExtra = extraTempTables.map((t) => `DROP TABLE IF EXISTS ${t};`).join(' ');
  await conn
    .query(
      `DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar; DROP TABLE IF EXISTS stg_rejects; DROP TABLE IF EXISTS stg_reject_scans; ${dropExtra}`,
    )
    .catch(() => undefined);
}

async function stageAndMaterializeToTmp(params: {
  readonly root: FileSystemDirectoryHandle;
  readonly engine: EngineInstance;
  readonly worker: IngestWorkerSession;
  readonly spec: ImportSpec;
  readonly sourceSegments: readonly string[];
  readonly tempPrefix: string;
  readonly srcRefKind?: 'line' | 'record' | 'cell';
}): Promise<{
  readonly tmpParquetSegs: readonly string[];
  readonly tmpSidecarSegs?: readonly string[];
  readonly cleanupSegs: Array<readonly string[]>;
  readonly warnings: ImportWarning[];
  readonly finalColumns: readonly ChecksumColumnDef[];
  readonly rowCount: number;
  readonly columnCount: number;
  readonly rejectCount: number;
  readonly castFailureCount: number;
  readonly castFailuresByColumn: Record<string, number>;
  readonly rowChecksumSha256: string;
}> {
  const { root, engine, worker, spec, sourceSegments, tempPrefix } = params;
  const warnings: ImportWarning[] = [];
  const cleanupSegs: Array<readonly string[]> = [];
  const registeredUris: string[] = [];

  const isExcel = spec.format === 'xlsx' || spec.format === 'xlsm' || spec.format === 'xls';
  const resolvedSrcRefKind = params.srcRefKind ?? (isExcel ? 'cell' : spec.dialect?.hasHeader ? 'record' : 'line');

  await ensureDirectory(root, ['tmp']);

  let extraTempTables: readonly string[] = [];

  return runWithDuckDbLock(engine.db, async () => {
    try {
      if (isExcel) {
        const arrow = await worker.extractExcelToArrow({
          sourceOpfsSegments: sourceSegments,
          spec,
        });
        warnings.push(...arrow.warnings);
        if (!engine.conn.insertArrowFromIPCStream) {
          throw new Error('DuckDB connection does not support insertArrowFromIPCStream');
        }
        await engine.conn.insertArrowFromIPCStream(arrow.arrowIpc, {
          name: 'stg_raw',
          create: true,
        });
      } else {
        if (!spec.dialect) {
          throw new IngestError({
            code: 'CORRUPT_FILE',
            title: 'Missing CSV delimiter configuration',
            explanation: 'No delimited-text dialect settings were provided for this import.',
            nextStep: 'Re-run file inspection and confirm the delimiter before importing.',
          });
        }

        const tmpUtf8Segs = tmpFileSegments(`${tempPrefix}.utf8.csv`);
        const prep = await worker.prepareCsvUtf8Tmp({
          sourceOpfsSegments: sourceSegments,
          encoding: spec.encoding ?? 'utf-8',
          targetTmpSegments: tmpUtf8Segs,
          lineEnding: spec.dialect.lineEnding,
          delimiter: spec.dialect.delimiter,
          quote: spec.dialect.quote,
          escape: spec.dialect.escape,
        });
        if (prep.transcoded) cleanupSegs.push(prep.utf8Segments);

        const utf8Uri = toDuckDbOpfsUri(prep.utf8Segments);
        await engine.db.registerOPFSFileName?.(utf8Uri);
        registeredUris.push(utf8Uri);

        try {
          const sniffRes = await engine.conn.query(buildSniffCsvSql(utf8Uri));
          const sniffRow = sniffRes.toArray()[0]?.toJSON() as DuckDbSniffRow | undefined;
          if (sniffRow?.Delimiter && sniffRow.Delimiter !== spec.dialect.delimiter) {
            warnings.push({
              code: 'DUCKDB_SNIFF_DIFF',
              severity: 'info',
              message: `DuckDB sniff_csv suggested delimiter ${JSON.stringify(sniffRow.Delimiter)}; imported with configured ${JSON.stringify(spec.dialect.delimiter)}.`,
            });
          }
        } catch {
          // Ignore sniff_csv heuristics failure on headerless/irregular CSVs; explicit dialect drives staging.
        }

        await engine.conn.query(buildCsvStageSql(utf8Uri, spec.dialect, spec.columns.length));
        await engine.db.dropFile?.(utf8Uri);
        if (prep.transcoded) {
          await removeOpfsEntry(root, prep.utf8Segments).catch(() => undefined);
        }
      }

      const rawCountRes = await engine.conn.query('SELECT count(*)::BIGINT AS c FROM stg_raw');
      const rawCount = toBigIntCount(rawCountRes.toArray()[0]?.toJSON().c);
      if (rawCount === 0n) {
        throw new IngestError({
          code: 'NO_DATA_FOUND',
          title: 'No valid data rows to import',
          explanation: 'All rows in the file were empty, skipped as headers, or rejected during CSV parsing.',
          nextStep: 'Check the delimiter, skip-rows, and quote settings and try again.',
        });
      }

      const rejTableRes = await engine.conn.query(
        "SELECT count(*)::BIGINT AS c FROM duckdb_tables() WHERE table_name = 'stg_rejects'",
      );
      const hasRejectsTable = toBigIntCount(rejTableRes.toArray()[0]?.toJSON().c) > 0n;

      const compiled = compileImportProjectionSql(
        spec,
        isExcel ? 'excel-arrow' : 'csv',
        resolvedSrcRefKind,
        hasRejectsTable,
      );
      extraTempTables = compiled.projectionSliceTables;

      for (const stmt of compiled.createProjectedStatements) {
        await engine.conn.query(stmt);
      }
      await materializeImportSidecar(engine.conn, compiled);

      // Assert I2/§5.1 invariant: _dm_row_id must preserve exact staged row count and be non-null, unique, dense 1..N.
      const rowIdRes = await engine.conn.query(compiled.rowIdCheckSql);
      const rowIdStats = rowIdRes.toArray()[0]?.toJSON();
      const totalRows = toBigIntCount(rowIdStats?.total_rows);
      const distinctIds = toBigIntCount(rowIdStats?.distinct_ids);
      const minId = toBigIntCount(rowIdStats?.min_id);
      const maxId = toBigIntCount(rowIdStats?.max_id);
      const nullIds = toBigIntCount(rowIdStats?.null_ids);

      if (
        totalRows !== rawCount ||
        nullIds !== 0n ||
        distinctIds !== totalRows ||
        (totalRows > 0n && (minId !== 1n || maxId !== totalRows))
      ) {
        throw new IngestError({
          code: 'ENGINE_FAILED',
          title: 'Internal row identity check failed',
          explanation: `Imported rows did not produce contiguous unique _dm_row_id values (rows=${totalRows}, distinct=${distinctIds}, range=${minId}..${maxId}).`,
          nextStep: 'No dataset was saved. Please report this file pattern and try again.',
        });
      }

      const failRows = (await engine.conn.query(compiled.castFailureCountsSql)).toArray().map((r) => r.toJSON());
      let rejectCount = 0;
      let castFailureCount = 0;
      const castFailuresByColumn: Record<string, number> = {};

      for (const row of failRows) {
        const colName = String(row.column_name ?? '');
        const count = Number(toBigIntCount(row.cnt));
        if (count <= 0) continue;
        if (colName === '_row') {
          rejectCount += count;
        } else {
          castFailureCount += count;
          castFailuresByColumn[colName] = count;
        }
      }

      if (rejectCount > 0 || castFailureCount > 0) {
        warnings.push({
          code: 'IMPORT_CAST_FAILURES',
          severity: 'warning',
          message: `${castFailureCount} cell value(s) could not be cast and ${rejectCount} malformed row(s) were rejected; original values were saved in the failure log.`,
        });
      }

      // Free large all-VARCHAR staging tables before ZSTD Parquet serialization so wasm32 RAM stays bounded.
      await engine.conn
        .query('DROP TABLE IF EXISTS stg_raw; DROP TABLE IF EXISTS stg_rejects; DROP TABLE IF EXISTS stg_reject_scans;')
        .catch(() => undefined);

      const tmpParquetSegs = tmpFileSegments(`${tempPrefix}.parquet`);
      const tmpParquetUri = toDuckDbOpfsUri(tmpParquetSegs);
      await engine.db.registerOPFSFileName?.(tmpParquetUri);
      registeredUris.push(tmpParquetUri);
      cleanupSegs.push(tmpParquetSegs);

      await engine.conn.query(
        `COPY stg_projected TO ${sqlStringLiteral(tmpParquetUri)} (FORMAT parquet, COMPRESSION zstd)`,
      );

      let tmpSidecarSegs: readonly string[] | undefined;
      if (rejectCount + castFailureCount > 0) {
        tmpSidecarSegs = tmpFileSegments(`${tempPrefix}.sidecar.parquet`);
        const tmpSidecarUri = toDuckDbOpfsUri(tmpSidecarSegs);
        await engine.db.registerOPFSFileName?.(tmpSidecarUri);
        registeredUris.push(tmpSidecarUri);
        cleanupSegs.push(tmpSidecarSegs);
        await engine.conn.query(
          `COPY stg_sidecar TO ${sqlStringLiteral(tmpSidecarUri)} (FORMAT parquet, COMPRESSION zstd)`,
        );
        await engine.db.dropFile?.(tmpSidecarUri);
      }

      // Free in-memory projected/sidecar tables before streaming the written Parquet file for row checksums.
      await engine.conn
        .query('DROP TABLE IF EXISTS stg_projected; DROP TABLE IF EXISTS stg_sidecar;')
        .catch(() => undefined);

      // Compute canonical dm-rowsha256-v1 back from the written Parquet file before dropping handles.
      const rowChecksumSha256 = await computeTableChecksum(
        engine.conn,
        `read_parquet(${sqlStringLiteral(tmpParquetUri)})`,
        compiled.finalColumns,
      );
      await engine.db.dropFile?.(tmpParquetUri);

      return {
        tmpParquetSegs,
        ...(tmpSidecarSegs ? { tmpSidecarSegs } : {}),
        cleanupSegs,
        warnings,
        finalColumns: compiled.finalColumns,
        rowCount: Number(totalRows),
        columnCount: compiled.finalColumns.length,
        rejectCount,
        castFailureCount,
        castFailuresByColumn,
        rowChecksumSha256,
      };
    } catch (error) {
      for (const uri of registeredUris) {
        await engine.db.dropFile?.(uri).catch(() => undefined);
      }
      for (const segs of cleanupSegs) {
        await removeOpfsEntry(root, segs).catch(() => undefined);
      }
      if (error instanceof IngestError) throw error;
      if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
      throw new IngestError(
        {
          code: 'ENGINE_FAILED',
          title: 'Import query execution failed',
          explanation: `DuckDB could not complete importing "${spec.datasetName}": ${error instanceof Error ? error.message : String(error)}`,
          nextStep: 'Check column types, date formats, and delimiter settings, then retry.',
          technicalDetails: error instanceof Error ? (error.stack ?? error.message) : String(error),
        },
        { cause: error },
      );
    } finally {
      await cleanupStagingTables(engine.conn, extraTempTables);
    }
  });
}

export async function importFromSpec(params: ExecuteImportParams): Promise<ExecuteImportResult> {
  const projectId = params.projectId ?? DEFAULT_PROJECT_ID;
  const now = params.now ?? new Date().toISOString();
  const parsedSpec = ImportSpecSchema.parse(params.spec);

  if (params.tier === 'large' && !parsedSpec.largeFileConfirmed) {
    throw new IngestError({
      code: 'UNRESOLVED_DECISION',
      title: 'Large dataset confirmation required',
      explanation: 'Large-tier files require explicit confirmation before importing into browser storage.',
      nextStep: 'Confirm the large-file warning and try importing again.',
    });
  }

  if (params.lockController) {
    const lockState = await params.lockController.acquire();
    if (lockState === 'held-elsewhere') {
      throw new IngestError({
        code: 'ENGINE_FAILED',
        title: 'Workspace is currently busy in another tab',
        explanation: 'Another open DataMind tab holds the single-writer workspace lock.',
        nextStep: 'Switch to that tab or close it before importing new data.',
      });
    }
  }

  const jobId = makeId('job');
  const datasetId = params.datasetId ?? makeId('ds');
  const versionId = params.versionId ?? makeId('ver');
  const auditId = params.auditId ?? makeId('aud');
  const sourceId = params.newSource?.id ?? params.existingSourceId ?? parsedSpec.sourceId;

  let sourceSegments: readonly string[];
  if (params.newSource) {
    sourceSegments = params.newSource.tmpOriginalSegments;
  } else {
    const existingSource = await params.metaDb.sources.get(sourceId);
    if (!existingSource) {
      throw new IngestError({
        code: 'NO_DATA_FOUND',
        title: 'Source file record not found',
        explanation: `Cannot import because original source "${sourceId}" is missing from local storage.`,
        nextStep: 'Upload and import the file from the beginning.',
      });
    }
    sourceSegments = opfsPathToSegments(existingSource.opfsPath);
  }

  await params.metaDb.jobs.put({
    id: jobId,
    projectId,
    kind: 'import',
    status: 'running',
    sourceId,
    tmpPaths: [],
    startedAt: now,
    updatedAt: now,
  });

  try {
    const staged = await stageAndMaterializeToTmp({
      root: params.root,
      engine: params.engine,
      worker: params.worker,
      spec: parsedSpec,
      sourceSegments,
      tempPrefix: jobId,
      ...(params.srcRefKind ? { srcRefKind: params.srcRefKind } : {}),
    });

    // Clean intermediate transcoded CSV tmp file immediately if created; Parquet/sidecar wait for commitImport.
    const intermediateUtf8 = staged.cleanupSegs.find((s) => s.join('/').endsWith('.utf8.csv'));

    const userSchema: VersionColumnSchema[] = [
      {
        name: '_dm_row_id',
        originalHeader: '_dm_row_id',
        type: 'integer',
        sqlType: 'BIGINT',
        role: 'identifier',
        defaultAggregation: 'none',
      },
      {
        name: '_dm_src_ref',
        originalHeader: '_dm_src_ref',
        type: 'text',
        sqlType: 'VARCHAR',
        role: 'text',
        defaultAggregation: 'none',
      },
      ...parsedSpec.columns.map((c, idx) => ({
        name: c.name,
        originalHeader: c.originalHeader,
        type: c.type,
        sqlType: staged.finalColumns[idx + 2]?.duckdbType ?? 'VARCHAR',
        role: c.role,
        defaultAggregation: c.defaultAggregation,
        ...(c.unit ? { unit: c.unit } : {}),
        ...(c.format ? { format: c.format } : {}),
      })),
    ];

    const allWarnings = [...(params.reportWarnings ?? []), ...staged.warnings];

    const importSpecRecord: ImportSpecRecord = {
      id: parsedSpec.id,
      sourceId,
      specVersion: 1,
      spec: parsedSpec,
      createdAt: parsedSpec.createdAt,
    };

    const datasetRecord: DatasetRecord = {
      id: datasetId,
      projectId,
      name: parsedSpec.datasetName,
      headVersionId: versionId,
      lineage: [sourceId],
      isSample: Boolean(params.isSample),
      ...(params.sampleLabel ? { sampleLabel: params.sampleLabel } : {}),
      createdAt: now,
      updatedAt: now,
    };

    const sourceBase: Omit<SourceRecord, 'opfsPath'> | undefined = params.newSource
      ? {
          id: params.newSource.id,
          projectId,
          fileName: params.newSource.fileName,
          byteSize: params.newSource.byteSize,
          sha256: params.newSource.sha256,
          detectedFormat: params.newSource.detectedFormat,
          uploadedAt: now,
        }
      : undefined;

    const auditRecord: AuditRecord = {
      id: auditId,
      datasetId,
      at: now,
      action: 'import',
      versionFrom: null,
      versionTo: versionId,
      details: `Imported ${staged.rowCount.toLocaleString('en-US')} rows (${parsedSpec.format.toUpperCase()})${parsedSpec.sheet ? ` from sheet "${parsedSpec.sheet}"` : ''}.`,
    };

    const commitRes = await commitImport(params.metaDb, params.root, {
      projectId,
      jobId,
      ...(params.newSource && sourceBase
        ? {
            newSource: {
              source: sourceBase,
              tmpOriginalSegments: params.newSource.tmpOriginalSegments,
            },
          }
        : { existingSourceId: sourceId }),
      importSpec: importSpecRecord,
      dataset: datasetRecord,
      version: {
        id: versionId,
        datasetId,
        seq: 1,
        parentVersionId: null,
        importSpecId: parsedSpec.id,
        stepId: null,
        schema: userSchema,
        rowCount: staged.rowCount,
        columnCount: staged.columnCount,
        rejectCount: staged.rejectCount,
        castFailureCount: staged.castFailureCount,
        castFailuresByColumn: staged.castFailuresByColumn,
        warnings: allWarnings,
        tier: params.tier,
        rowChecksum: {
          format: ROW_CHECKSUM_FORMAT,
          sha256: staged.rowChecksumSha256,
        },
        engine: {
          app: params.appVersion ?? '0.0.0',
          duckdb: params.engine.duckdbVersion,
        },
        materialized: true,
        createdAt: now,
      },
      tmpParquetSegments: staged.tmpParquetSegs,
      ...(staged.tmpSidecarSegs ? { tmpSidecarSegments: staged.tmpSidecarSegs } : {}),
      audit: auditRecord,
    });

    if (intermediateUtf8) {
      await removeOpfsEntry(params.root, intermediateUtf8).catch(() => undefined);
    }

    const versionRecord = await params.metaDb.versions.get(versionId);
    const sourceRecord = sourceBase
      ? { ...sourceBase, opfsPath: commitRes.sourceOpfsPath ?? toOpfsPath(sourceOriginalSegments(projectId, sourceId)) }
      : await params.metaDb.sources.get(sourceId);

    if (!versionRecord) {
      throw new Error(`Committed version ${versionId} missing from IndexedDB`);
    }

    return {
      dataset: datasetRecord,
      version: versionRecord,
      source: sourceRecord,
      importSpec: importSpecRecord,
      warnings: allWarnings,
    };
  } catch (error) {
    const cancelled = error instanceof IngestError && error.code === 'CANCELLED';
    await params.metaDb.jobs
      .update(jobId, {
        status: cancelled ? 'cancelled' : 'failed',
        updatedAt: new Date().toISOString(),
        errorMessage: error instanceof Error ? error.message : String(error),
      })
      .catch(() => undefined);
    throw error;
  }
}

export async function replayImportSpec(params: {
  readonly metaDb: DataMindDB;
  readonly root: FileSystemDirectoryHandle;
  readonly engine: EngineInstance;
  readonly worker: IngestWorkerSession;
  readonly expectedVersionId: string;
}): Promise<ReplayResult> {
  const version = await params.metaDb.versions.get(params.expectedVersionId);
  if (!version) throw new Error(`Version "${params.expectedVersionId}" not found.`);
  const specRec = await params.metaDb.importSpecs.get(version.importSpecId);
  if (!specRec) throw new Error(`ImportSpec "${version.importSpecId}" not found.`);
  const sourceRec = await params.metaDb.sources.get(specRec.sourceId);
  if (!sourceRec) throw new Error(`Source "${specRec.sourceId}" not found.`);

  const sourceSegs = opfsPathToSegments(sourceRec.opfsPath);
  const hashRes = await params.worker.hashOpfsFile(sourceSegs);
  const sourceSha256Matched = hashRes.sha256 === sourceRec.sha256;

  const staged = await stageAndMaterializeToTmp({
    root: params.root,
    engine: params.engine,
    worker: params.worker,
    spec: specRec.spec,
    sourceSegments: sourceSegs,
    tempPrefix: makeId('replay'),
  });

  try {
    const matched =
      sourceSha256Matched &&
      staged.rowCount === version.rowCount &&
      staged.columnCount === version.columnCount &&
      staged.rejectCount === version.rejectCount &&
      staged.castFailureCount === version.castFailureCount &&
      staged.rowChecksumSha256 === version.rowChecksum.sha256;

    await params.metaDb.audit.put({
      id: makeId('aud'),
      datasetId: version.datasetId,
      at: new Date().toISOString(),
      action: 'replay',
      versionFrom: version.id,
      versionTo: version.id,
      details: matched
        ? `Replay verified exact checksum match (${staged.rowChecksumSha256.slice(0, 12)}...).`
        : `Replay mismatch detected (expected ${version.rowChecksum.sha256.slice(0, 12)}..., got ${staged.rowChecksumSha256.slice(0, 12)}...).`,
    });

    return {
      matched,
      sourceSha256Matched,
      expectedChecksum: version.rowChecksum.sha256,
      replayChecksum: staged.rowChecksumSha256,
      expectedRowCount: version.rowCount,
      replayRowCount: staged.rowCount,
      expectedColumnCount: version.columnCount,
      replayColumnCount: staged.columnCount,
      expectedRejectCount: version.rejectCount,
      replayRejectCount: staged.rejectCount,
      expectedCastFailureCount: version.castFailureCount,
      replayCastFailureCount: staged.castFailureCount,
    };
  } finally {
    for (const segs of staged.cleanupSegs) {
      await removeOpfsEntry(params.root, segs).catch(() => undefined);
    }
  }
}

export async function verifyVersionIntegrity(params: {
  readonly projectId?: string;
  readonly metaDb: DataMindDB;
  readonly root: FileSystemDirectoryHandle;
  readonly engine: EngineInstance;
  readonly worker: IngestWorkerSession;
  readonly versionId: string;
}): Promise<VerifyIntegrityResult> {
  const projectId = params.projectId ?? DEFAULT_PROJECT_ID;
  const version = await params.metaDb.versions.get(params.versionId);
  if (!version) throw new Error(`Version "${params.versionId}" not found.`);
  const dataset = await params.metaDb.datasets.get(version.datasetId);
  const specRec = await params.metaDb.importSpecs.get(version.importSpecId);

  let sourceIntact: boolean | null = null;
  if (specRec) {
    const sourceRec = await params.metaDb.sources.get(specRec.sourceId);
    if (sourceRec) {
      try {
        const res = await params.worker.hashOpfsFile(opfsPathToSegments(sourceRec.opfsPath));
        sourceIntact = res.sha256 === sourceRec.sha256 && res.byteSize === sourceRec.byteSize;
      } catch {
        sourceIntact = false;
      }
    }
  }

  const pqSegments = versionParquetSegments(projectId, version.datasetId, version.id);
  // Touch handle first to fail explicitly if OPFS file is missing.
  await getFileHandleAt(params.root, pqSegments, false);
  const pqUri = toDuckDbOpfsUri(pqSegments);

  const actualChecksum = await runWithDuckDbLock(params.engine.db, async () => {
    await params.engine.db.registerOPFSFileName?.(pqUri);
    try {
      const cols = schemaToChecksumColumns(version.schema);
      return await computeTableChecksum(params.engine.conn, `read_parquet(${sqlStringLiteral(pqUri)})`, cols);
    } finally {
      await params.engine.db.dropFile?.(pqUri).catch(() => undefined);
    }
  });

  const parquetChecksumMatched = actualChecksum === version.rowChecksum.sha256;
  const verified = parquetChecksumMatched && sourceIntact !== false;
  const checkedAt = new Date().toISOString();

  if (dataset) {
    await params.metaDb.audit.put({
      id: makeId('aud'),
      datasetId: dataset.id,
      at: checkedAt,
      action: 'verify',
      versionFrom: version.id,
      versionTo: version.id,
      details: verified
        ? `Integrity check passed (dm-rowsha256-v1 ${actualChecksum.slice(0, 12)}...).`
        : `Integrity check failed (sourceIntact=${String(sourceIntact)}, parquetMatched=${String(parquetChecksumMatched)}).`,
    });
  }

  return {
    verified,
    sourceIntact,
    parquetChecksumMatched,
    expectedChecksum: version.rowChecksum.sha256,
    actualChecksum,
    checkedAt,
  };
}
