// Dedicated ingestion Web Worker: streaming SHA-256 + OPFS staging, container/zip/dimension pre-checks,
// text encoding/dialect detection, lazy-loaded SheetJS parsing, and Arrow IPC Excel extraction.
// NEVER import React or DOM UI libraries here; `xlsx` is imported lazily ONLY in this worker.
import { Field, Int32, makeData, makeVector, Schema, Table, tableToIPC, Utf8, type Vector } from 'apache-arrow';
import * as Comlink from 'comlink';
import { createSHA256 } from 'hash-wasm';
import { type DetectOverrides, detectAndProposeImport } from '../engine/ingest/detect';
import { transcodeFileToUtf8Stream } from '../engine/ingest/encoding';
import {
  createQuotaExceededError,
  IngestError,
  type IngestErrorDetails,
  isQuotaExceededError,
} from '../engine/ingest/errors';
import { extractExcelRegion, summarizeExcelWorkbook, type XlsxApi } from '../engine/ingest/excel';
import { sniffFileContainer } from '../engine/ingest/format';
import type { DetectionReport, ImportSpec, ImportWarning, TextEncoding } from '../engine/ingest/specs';
import { readXlsxDimensionsCheap, readZipDirectory, validateZipEntries } from '../engine/ingest/zip';
import { classifyCsvSize, classifyExcelSize, DATASET_LIMITS } from '../engine/limits';
import { getFileHandleAt, getOpfsRoot, removeOpfsEntry, writeBytesToOpfs } from '../engine/storage/opfs';

export type WorkerResult<T> =
  { readonly ok: true; readonly data: T } | { readonly ok: false; readonly error: IngestErrorDetails };

export interface StageAndDetectRequest {
  readonly file: Blob;
  readonly fileName: string;
  readonly sourceId: string;
  readonly specId: string;
  readonly tmpOriginalSegments?: readonly string[];
  readonly overrides?: DetectOverrides;
  readonly stageToOpfs?: boolean;
}

export interface StageAndDetectData {
  readonly sourceId: string;
  readonly sha256: string;
  readonly tmpOriginalSegments?: readonly string[];
  readonly report: DetectionReport;
  readonly proposedSpec: ImportSpec;
}

export interface RedetectRequest {
  readonly sourceId: string;
  readonly specId: string;
  readonly opfsSegments?: readonly string[];
  readonly fileName?: string;
  readonly sha256?: string;
  readonly overrides?: DetectOverrides;
}

export interface PrepareCsvUtf8Request {
  readonly sourceOpfsSegments: readonly string[];
  readonly encoding: TextEncoding;
  readonly targetTmpSegments: readonly string[];
}

export interface PrepareCsvUtf8Result {
  readonly transcoded: boolean;
  readonly utf8Segments: readonly string[];
  readonly strippedBom: boolean;
}

export interface ExtractExcelArrowRequest {
  readonly sourceOpfsSegments: readonly string[];
  readonly spec: ImportSpec;
}

export interface ExtractExcelArrowResult {
  readonly arrowIpc: Uint8Array<ArrayBuffer>;
  readonly rowCount: number;
  readonly warnings: readonly ImportWarning[];
  readonly sheetName: string;
}

interface StagedCacheEntry {
  readonly blob: Blob;
  readonly sha256: string;
  readonly fileName: string;
  readonly tmpOriginalSegments?: readonly string[];
}

const stagedCache = new Map<string, StagedCacheEntry>();

async function loadXlsx(): Promise<XlsxApi> {
  const mod = await import('xlsx');
  return mod as unknown as XlsxApi;
}

function serializeError(error: unknown): IngestErrorDetails {
  if (error instanceof IngestError) return error.toJSON();
  if (isQuotaExceededError(error)) return createQuotaExceededError(error).toJSON();
  const message = error instanceof Error ? error.message : String(error);
  return {
    code: 'ENGINE_FAILED',
    title: 'File processing failed',
    explanation: `An unexpected error occurred while reading this file: ${message}`,
    nextStep: 'Check that the file is not corrupted or locked by another application and try again.',
    technicalDetails: error instanceof Error ? (error.stack ?? error.message) : String(error),
  };
}

/** Runs cheap header, limit, ZIP, and <dimension> guards BEFORE streaming bytes to OPFS or hashing. */
async function precheckBeforeStaging(blob: Blob, fileName: string, requestedSheet?: string): Promise<void> {
  const headBytes = new Uint8Array(await blob.slice(0, Math.min(blob.size, 65_536)).arrayBuffer());
  const container = sniffFileContainer(fileName, blob.size, headBytes);

  if (container.kind === 'text') {
    const check = classifyCsvSize({ bytes: blob.size });
    if (!check.accepted) {
      throw new IngestError({
        code: 'OVER_LIMIT',
        title: 'File exceeds the 400 MB limit',
        explanation: check.reason ?? 'This CSV/text file is larger than 400 MB.',
        nextStep: 'Split or filter the file before importing.',
      });
    }
    return;
  }

  const excelCheck = classifyExcelSize({ bytes: blob.size });
  if (!excelCheck.accepted) {
    throw new IngestError({
      code: 'OVER_LIMIT',
      title: 'Workbook exceeds the 100 MB limit',
      explanation: excelCheck.reason ?? 'This Excel workbook is larger than 100 MB.',
      nextStep: 'Export the needed sheet to CSV (up to 400 MB) before importing.',
    });
  }

  if (container.kind === 'zip') {
    const entries = await readZipDirectory(blob);
    validateZipEntries(entries);
    const dims = await readXlsxDimensionsCheap(blob, entries);
    const picked = requestedSheet ? dims.find((d) => d.sheetName === requestedSheet) : undefined;
    if (picked && picked.cells > DATASET_LIMITS.excel.large.maxCells) {
      const check = classifyExcelSize({ bytes: blob.size, cells: picked.cells });
      throw new IngestError({
        code: 'OVER_LIMIT',
        title: 'Sheet exceeds the 8,000,000-cell limit',
        explanation: check.reason ?? 'This Excel sheet exceeds 8,000,000 cells.',
        nextStep: 'Export the sheet to CSV and import that file instead.',
      });
    }
    const nonEmpty = dims.filter((d) => d.cells > 0 || !d.hidden);
    if (nonEmpty.length > 0 && nonEmpty.every((d) => d.cells > DATASET_LIMITS.excel.large.maxCells)) {
      const check = classifyExcelSize({ bytes: blob.size, cells: nonEmpty[0]?.cells ?? 0 });
      throw new IngestError({
        code: 'OVER_LIMIT',
        title: 'Workbook exceeds the 8,000,000-cell limit',
        explanation: check.reason ?? 'All sheets in this workbook exceed 8,000,000 cells.',
        nextStep: 'Export the needed sheet to CSV and import that file instead.',
      });
    }
  }
}

async function streamSha256AndOptionalOpfsStage(
  blob: Blob,
  tmpOriginalSegments?: readonly string[],
): Promise<{ readonly sha256: string; readonly stagedBlob: Blob }> {
  const hasher = await createSHA256();
  hasher.init();

  let root: FileSystemDirectoryHandle | null = null;
  let writable: FileSystemWritableFileStream | null = null;
  let stagedHandle: FileSystemFileHandle | null = null;

  if (tmpOriginalSegments && tmpOriginalSegments.length > 0) {
    try {
      root = await getOpfsRoot();
      stagedHandle = await getFileHandleAt(root, tmpOriginalSegments, true);
      writable = await stagedHandle.createWritable();
    } catch (error) {
      if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
      throw error;
    }
  }

  const reader = blob.stream().getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hasher.update(value);
      if (writable) {
        await writable.write(value as Uint8Array<ArrayBuffer>);
      }
    }
    if (writable) await writable.close();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (writable) await writable.abort().catch(() => undefined);
    if (root && tmpOriginalSegments) {
      await removeOpfsEntry(root, tmpOriginalSegments).catch(() => undefined);
    }
    if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
    throw error;
  }

  const sha256 = hasher.digest('hex');
  const stagedBlob = stagedHandle ? await stagedHandle.getFile() : blob;
  return { sha256, stagedBlob };
}

const utf8Encoder = new TextEncoder();

/**
 * Builds an Arrow Utf8 vector directly from typed buffers without calling `vectorFromArray` / `Builder`
 * (which internally uses `new Function` via `createIsValidFunction` and fails strict `script-src 'self' 'wasm-unsafe-eval'`).
 */
function makeUtf8Vector(values: readonly (string | null)[]): Vector<Utf8> {
  const length = values.length;
  const encoded: Array<Uint8Array | null> = new Array(length);
  const valueOffsets = new Int32Array(length + 1);
  let totalBytes = 0;
  let nullCount = 0;

  for (let i = 0; i < length; i++) {
    valueOffsets[i] = totalBytes;
    const raw = values[i];
    if (raw === null || raw === undefined) {
      encoded[i] = null;
      nullCount++;
    } else {
      const bytes = utf8Encoder.encode(raw);
      encoded[i] = bytes;
      totalBytes += bytes.byteLength;
    }
  }
  valueOffsets[length] = totalBytes;

  const data = new Uint8Array(totalBytes);
  let writePos = 0;
  let nullBitmap: Uint8Array | undefined;
  if (nullCount > 0) {
    nullBitmap = new Uint8Array((length + 7) >> 3);
  }

  for (let i = 0; i < length; i++) {
    const bytes = encoded[i];
    if (bytes === null || bytes === undefined) continue;
    data.set(bytes, writePos);
    writePos += bytes.byteLength;
    if (nullBitmap) {
      nullBitmap[i >>> 3] = (nullBitmap[i >>> 3] ?? 0) | (1 << (i & 7));
    }
  }

  const arrowData = makeData({
    type: new Utf8(),
    offset: 0,
    length,
    nullCount,
    ...(nullBitmap ? { nullBitmap } : {}),
    valueOffsets,
    data,
  });
  return makeVector(arrowData);
}

function buildArrowIpcFromExcel(
  spec: ImportSpec,
  rows: readonly { readonly rowId: number; readonly srcRef: string; readonly values: readonly (string | null)[] }[],
): Uint8Array<ArrayBuffer> {
  const fields: Field[] = [new Field('_dm_row_id', new Int32(), false), new Field('_dm_src_ref', new Utf8(), false)];

  const rowIds = new Int32Array(rows.length);
  const srcRefs: string[] = new Array(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    rowIds[i] = r.rowId;
    srcRefs[i] = r.srcRef;
  }

  const columns: Record<string, Vector> = {
    _dm_row_id: makeVector(rowIds),
    _dm_src_ref: makeUtf8Vector(srcRefs),
  };

  for (let colPos = 0; colPos < spec.columns.length; colPos++) {
    const col = spec.columns[colPos];
    if (!col) continue;
    const rawKey = `raw_${colPos}`;
    fields.push(new Field(rawKey, new Utf8(), true));
    const colValues: Array<string | null> = new Array(rows.length);
    for (let r = 0; r < rows.length; r++) {
      colValues[r] = rows[r]?.values[col.sourceIndex] ?? null;
    }
    columns[rawKey] = makeUtf8Vector(colValues);
  }

  const schema = new Schema(fields);
  const table = new Table(schema, columns);
  const ipc = tableToIPC(table, 'stream');
  const copy = new Uint8Array(ipc.byteLength);
  copy.set(ipc);
  return copy as Uint8Array<ArrayBuffer>;
}

const workerApi = {
  async stageAndDetect(req: StageAndDetectRequest): Promise<WorkerResult<StageAndDetectData>> {
    try {
      await precheckBeforeStaging(req.file, req.fileName, req.overrides?.sheet);

      const shouldStage = req.stageToOpfs !== false && Boolean(req.tmpOriginalSegments?.length);
      const { sha256, stagedBlob } = await streamSha256AndOptionalOpfsStage(
        req.file,
        shouldStage ? req.tmpOriginalSegments : undefined,
      );

      stagedCache.set(req.sourceId, {
        blob: stagedBlob,
        sha256,
        fileName: req.fileName,
        ...(shouldStage && req.tmpOriginalSegments ? { tmpOriginalSegments: req.tmpOriginalSegments } : {}),
      });

      const { report, proposedSpec } = await detectAndProposeImport({
        sourceId: req.sourceId,
        specId: req.specId,
        fileName: req.fileName,
        byteSize: stagedBlob.size,
        sha256,
        blob: stagedBlob,
        loadXlsx,
        ...(req.overrides ? { overrides: req.overrides } : {}),
      });

      return {
        ok: true,
        data: {
          sourceId: req.sourceId,
          sha256,
          ...(shouldStage && req.tmpOriginalSegments ? { tmpOriginalSegments: req.tmpOriginalSegments } : {}),
          report,
          proposedSpec,
        },
      };
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  },

  async redetect(req: RedetectRequest): Promise<WorkerResult<StageAndDetectData>> {
    try {
      let cached = stagedCache.get(req.sourceId);
      const opfsRequested = req.opfsSegments && req.opfsSegments.length > 0;
      const cacheMatchesPath =
        cached && (!opfsRequested || cached.tmpOriginalSegments?.join('/') === req.opfsSegments?.join('/'));

      if (opfsRequested && !cacheMatchesPath && req.opfsSegments) {
        const root = await getOpfsRoot();
        const fh = await getFileHandleAt(root, req.opfsSegments, false);
        const file = await fh.getFile();
        let sha256 = req.sha256;
        if (!sha256) {
          const hasher = await createSHA256();
          hasher.init();
          const reader = file.stream().getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            hasher.update(value);
          }
          sha256 = hasher.digest('hex');
        }
        cached = {
          blob: file,
          sha256,
          fileName: req.fileName ?? file.name ?? 'dataset',
          tmpOriginalSegments: req.opfsSegments,
        };
        stagedCache.set(req.sourceId, cached);
      } else if (!cached && req.opfsSegments && req.opfsSegments.length > 0) {
        const root = await getOpfsRoot();
        const fh = await getFileHandleAt(root, req.opfsSegments, false);
        const file = await fh.getFile();
        let sha256 = req.sha256;
        if (!sha256) {
          const hasher = await createSHA256();
          hasher.init();
          const reader = file.stream().getReader();
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            hasher.update(value);
          }
          sha256 = hasher.digest('hex');
        }
        cached = {
          blob: file,
          sha256,
          fileName: req.fileName ?? file.name ?? 'dataset',
        };
        stagedCache.set(req.sourceId, cached);
      }

      if (!cached) {
        throw new IngestError({
          code: 'NO_DATA_FOUND',
          title: 'Staged file is no longer available',
          explanation: 'The temporary file from step 1 was not found in worker memory or OPFS.',
          nextStep: 'Choose the file again to restart the import.',
        });
      }

      const { report, proposedSpec } = await detectAndProposeImport({
        sourceId: req.sourceId,
        specId: req.specId,
        fileName: req.fileName ?? cached.fileName,
        byteSize: cached.blob.size,
        sha256: cached.sha256,
        blob: cached.blob,
        loadXlsx,
        ...(req.overrides ? { overrides: req.overrides } : {}),
      });

      return {
        ok: true,
        data: {
          sourceId: req.sourceId,
          sha256: cached.sha256,
          ...(cached.tmpOriginalSegments ? { tmpOriginalSegments: cached.tmpOriginalSegments } : {}),
          report,
          proposedSpec,
        },
      };
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  },

  async hashOpfsFile(
    segments: readonly string[],
  ): Promise<WorkerResult<{ readonly sha256: string; readonly byteSize: number }>> {
    try {
      const root = await getOpfsRoot();
      const fh = await getFileHandleAt(root, segments, false);
      const file = await fh.getFile();
      const hasher = await createSHA256();
      hasher.init();
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        hasher.update(value);
      }
      return { ok: true, data: { sha256: hasher.digest('hex'), byteSize: file.size } };
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  },

  async prepareCsvUtf8Tmp(req: PrepareCsvUtf8Request): Promise<WorkerResult<PrepareCsvUtf8Result>> {
    try {
      const root = await getOpfsRoot();
      const fh = await getFileHandleAt(root, req.sourceOpfsSegments, false);
      const file = await fh.getFile();
      const head = new Uint8Array(await file.slice(0, Math.min(file.size, 3)).arrayBuffer());
      const hasUtf8Bom = head.length >= 3 && head[0] === 0xef && head[1] === 0xbb && head[2] === 0xbf;

      if (req.encoding === 'utf-8' && !hasUtf8Bom) {
        return {
          ok: true,
          data: {
            transcoded: false,
            utf8Segments: req.sourceOpfsSegments,
            strippedBom: false,
          },
        };
      }

      const stream = await transcodeFileToUtf8Stream(file, req.encoding);
      await writeBytesToOpfs(root, req.targetTmpSegments, stream);
      return {
        ok: true,
        data: {
          transcoded: true,
          utf8Segments: req.targetTmpSegments,
          strippedBom: hasUtf8Bom || req.encoding === 'utf-16le' || req.encoding === 'utf-16be',
        },
      };
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  },

  async extractExcelToArrow(req: ExtractExcelArrowRequest): Promise<WorkerResult<ExtractExcelArrowResult>> {
    try {
      const root = await getOpfsRoot();
      const fh = await getFileHandleAt(root, req.sourceOpfsSegments, false);
      const file = await fh.getFile();
      const bytes = new Uint8Array(await file.arrayBuffer());
      const xlsx = await loadXlsx();

      const wb = xlsx.read(bytes, {
        type: 'array',
        dense: true,
        cellNF: true,
        cellFormula: true,
        cellStyles: true,
        bookVBA: false,
        cellDates: false,
        ...(req.spec.sheet ? { sheets: [req.spec.sheet] } : {}),
      });

      const summary = summarizeExcelWorkbook(wb, xlsx);
      const targetSheet =
        req.spec.sheet ?? (summary.sheets.find((s) => !s.hidden && s.regions.length > 0) ?? summary.sheets[0])?.name;
      const sheetSummary = summary.sheets.find((s) => s.name === targetSheet);
      const region = req.spec.region ?? sheetSummary?.regions[0];

      if (!targetSheet || !region) {
        throw new IngestError({
          code: 'NO_DATA_FOUND',
          title: 'No worksheet region selected',
          explanation: 'Could not locate the selected sheet or table region in the workbook.',
          nextStep: 'Select a valid sheet and region and retry.',
        });
      }

      const extraction = extractExcelRegion(wb, xlsx, targetSheet, region, {
        ...(req.spec.headerRows.length > 0 ? { headerRows: req.spec.headerRows } : {}),
        mergedDataPolicy: req.spec.mergedDataPolicy,
        decisions: req.spec.decisions,
        sampleLimit: 50,
      });

      if (extraction.stagingRows.length === 0) {
        throw new IngestError({
          code: 'NO_DATA_FOUND',
          title: 'Selected region contains no data rows',
          explanation: `Sheet "${targetSheet}" region ${region.ref} has no non-empty rows below the header.`,
          nextStep: 'Adjust the header row or pick another sheet or region.',
        });
      }

      const arrowIpc = buildArrowIpcFromExcel(req.spec, extraction.stagingRows);
      return Comlink.transfer(
        {
          ok: true,
          data: {
            arrowIpc,
            rowCount: extraction.stagingRows.length,
            warnings: extraction.warnings,
            sheetName: targetSheet,
          },
        },
        [arrowIpc.buffer],
      );
    } catch (error) {
      return { ok: false, error: serializeError(error) };
    }
  },
};

export type IngestWorkerApi = typeof workerApi;

Comlink.expose(workerApi);
