// Imports built-in synthetic sample datasets through the normal ingestion pipeline (M1_PLAN §4.1 step 5).
import { getLoadedEngine } from '@/app/engine';
import type { IngestDuckDb, IngestDuckDbConnection } from '@/engine/ingest/duckdb-types';
import { IngestError } from '@/engine/ingest/errors';
import { suggestDatasetName } from '@/engine/ingest/names';
import { type ExecuteImportResult, importFromSpec } from '@/engine/ingest/pipeline';
import { type DataMindDB, DEFAULT_PROJECT_ID } from '@/engine/storage/db';
import type { WriterLockController } from '@/engine/storage/lock';
import { getOpfsRoot, removeOpfsEntry, tmpFileSegments } from '@/engine/storage/opfs';
import { createIngestWorkerSession } from '@/workers/ingest-client';
import { SAMPLE_DATASET_LABEL, type SampleDatasetEntry } from './sample-catalog';

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function opfsPathToSegments(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

export async function loadSyntheticSampleDataset(params: {
  readonly sample: SampleDatasetEntry;
  readonly db: DataMindDB;
  readonly lockController: WriterLockController;
  readonly projectId?: string;
}): Promise<readonly ExecuteImportResult[]> {
  const loadedEngine = getLoadedEngine();
  if (!loadedEngine) {
    throw new IngestError({
      code: 'ENGINE_FAILED',
      title: 'Analysis engine is still loading',
      explanation: 'DuckDB WebAssembly must finish initializing before importing sample datasets.',
      nextStep: 'Wait a moment until the engine status shows Ready, then click Load sample again.',
    });
  }

  const response = await fetch(params.sample.url, { credentials: 'same-origin' });
  if (!response.ok) {
    throw new IngestError({
      code: 'NO_DATA_FOUND',
      title: `Could not load ${params.sample.fileName}`,
      explanation: `Fetching local asset "${params.sample.url}" returned HTTP ${response.status}.`,
      nextStep: 'Reload the page and try again.',
    });
  }

  const blob = await response.blob();
  const worker = createIngestWorkerSession();
  const root = await getOpfsRoot();
  const projectId = params.projectId ?? DEFAULT_PROJECT_ID;
  const sourceId = makeId('src');
  const tmpSegs = tmpFileSegments(`${sourceId}.original`);
  const results: ExecuteImportResult[] = [];
  let persistedSourceId: string | null = null;
  let sourceOpfsSegments: readonly string[] = tmpSegs;

  try {
    const sheets = params.sample.sheetsToImport;
    const firstSheet = sheets?.[0];

    const firstDetect = await worker.stageAndDetect({
      file: blob,
      fileName: params.sample.fileName,
      sourceId,
      specId: makeId('spec'),
      tmpOriginalSegments: tmpSegs,
      ...(firstSheet
        ? {
            overrides: {
              sheet: firstSheet,
              decisions: { sheet_selection: firstSheet },
              datasetName: suggestDatasetName(params.sample.fileName, firstSheet),
            },
          }
        : {}),
    });

    if (firstDetect.report.needsDecision.length > 0) {
      throw new IngestError({
        code: 'UNRESOLVED_DECISION',
        title: `Sample "${params.sample.fileName}" requested manual decisions`,
        explanation: 'Synthetic samples are expected to import cleanly without blocking ambiguity.',
        nextStep: 'Open the import wizard to inspect the file manually.',
      });
    }

    const firstResult = await importFromSpec({
      projectId,
      metaDb: params.db,
      root,
      engine: {
        db: loadedEngine.db as unknown as IngestDuckDb,
        conn: loadedEngine.conn as unknown as IngestDuckDbConnection,
        duckdbVersion: loadedEngine.duckdbVersion,
      },
      worker,
      spec: firstDetect.proposedSpec,
      tier: firstDetect.report.tier,
      newSource: {
        id: sourceId,
        fileName: params.sample.fileName,
        byteSize: blob.size,
        sha256: firstDetect.sha256,
        detectedFormat: firstDetect.report.detectedFormat,
        tmpOriginalSegments: tmpSegs,
      },
      reportWarnings: firstDetect.report.warnings,
      srcRefKind: firstDetect.report.srcRefKind,
      lockController: params.lockController,
      isSample: true,
      sampleLabel: SAMPLE_DATASET_LABEL,
    });
    results.push(firstResult);
    const createdSource = firstResult.source;
    if (!createdSource) {
      throw new Error('Expected persisted sample workbook source record');
    }
    persistedSourceId = createdSource.id;
    sourceOpfsSegments = opfsPathToSegments(createdSource.opfsPath);

    if (sheets && sheets.length > 1) {
      for (let i = 1; i < sheets.length; i++) {
        const sheetName = sheets[i];
        if (!sheetName) continue;
        const redetected = await worker.redetect({
          sourceId: persistedSourceId,
          specId: makeId('spec'),
          opfsSegments: sourceOpfsSegments,
          fileName: params.sample.fileName,
          sha256: firstDetect.sha256,
          overrides: {
            sheet: sheetName,
            decisions: { sheet_selection: sheetName },
            datasetName: suggestDatasetName(params.sample.fileName, sheetName),
          },
        });
        const nextResult = await importFromSpec({
          projectId,
          metaDb: params.db,
          root,
          engine: {
            db: loadedEngine.db as unknown as IngestDuckDb,
            conn: loadedEngine.conn as unknown as IngestDuckDbConnection,
            duckdbVersion: loadedEngine.duckdbVersion,
          },
          worker,
          spec: redetected.proposedSpec,
          tier: redetected.report.tier,
          existingSourceId: persistedSourceId,
          reportWarnings: redetected.report.warnings,
          srcRefKind: redetected.report.srcRefKind,
          lockController: params.lockController,
          isSample: true,
          sampleLabel: SAMPLE_DATASET_LABEL,
        });
        results.push(nextResult);
      }
    }

    return results;
  } catch (err) {
    if (!persistedSourceId) {
      await removeOpfsEntry(root, tmpSegs).catch(() => undefined);
    }
    throw err;
  } finally {
    worker.dispose();
  }
}
