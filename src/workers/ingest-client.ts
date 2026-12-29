// Main-thread Comlink client for the dedicated ingestion Web Worker (ARCHITECTURE §5.1, FR-ING-001..018).
// Cancelling a session immediately terminates the worker so in-flight memory is freed cleanly.
import * as Comlink from 'comlink';
import { IngestError } from '../engine/ingest/errors';
import type {
  ExtractExcelArrowRequest,
  ExtractExcelArrowResult,
  IngestWorkerApi,
  PrepareCsvUtf8Request,
  PrepareCsvUtf8Result,
  RedetectRequest,
  StageAndDetectData,
  StageAndDetectRequest,
  WorkerResult,
} from './ingest.worker';

export interface IngestWorkerSession {
  readonly cancelled: boolean;
  stageAndDetect(req: StageAndDetectRequest): Promise<StageAndDetectData>;
  redetect(req: RedetectRequest): Promise<StageAndDetectData>;
  hashOpfsFile(segments: readonly string[]): Promise<{ readonly sha256: string; readonly byteSize: number }>;
  prepareCsvUtf8Tmp(req: PrepareCsvUtf8Request): Promise<PrepareCsvUtf8Result>;
  extractExcelToArrow(req: ExtractExcelArrowRequest): Promise<ExtractExcelArrowResult>;
  cancel(): void;
  dispose(): void;
}

function createCancelledError(): IngestError {
  return new IngestError({
    code: 'CANCELLED',
    title: 'Import cancelled',
    explanation: 'The file import was cancelled before finishing.',
    nextStep: 'Your existing datasets remain untouched. Choose a file whenever you are ready to start again.',
  });
}

function unwrap<T>(res: WorkerResult<T>, cancelled: boolean): T {
  if (cancelled) throw createCancelledError();
  if (!res.ok) throw new IngestError(res.error);
  return res.data;
}

export function createIngestWorkerSession(): IngestWorkerSession {
  const worker = new Worker(new URL('./ingest.worker.ts', import.meta.url), { type: 'module' });
  const proxy = Comlink.wrap<IngestWorkerApi>(worker);
  let cancelled = false;
  let disposed = false;
  const rejecters = new Set<(err: Error) => void>();

  const runCall = async <T>(fn: () => Promise<WorkerResult<T>>): Promise<T> => {
    if (cancelled || disposed) throw createCancelledError();
    return new Promise<T>((resolve, reject) => {
      rejecters.add(reject);
      fn()
        .then((res) => {
          rejecters.delete(reject);
          try {
            resolve(unwrap(res, cancelled));
          } catch (error) {
            reject(error);
          }
        })
        .catch((error) => {
          rejecters.delete(reject);
          if (cancelled) {
            reject(createCancelledError());
          } else {
            reject(error);
          }
        });
    });
  };

  const terminate = (asCancelled: boolean) => {
    if (disposed) return;
    disposed = true;
    cancelled = asCancelled;
    if (asCancelled) {
      for (const reject of rejecters) {
        reject(createCancelledError());
      }
      rejecters.clear();
    }
    try {
      proxy[Comlink.releaseProxy]();
    } catch {
      // Ignore cleanup errors if worker is already terminating.
    }
    worker.terminate();
  };

  return {
    get cancelled() {
      return cancelled;
    },
    stageAndDetect: (req) => runCall(() => proxy.stageAndDetect(req)),
    redetect: (req) => runCall(() => proxy.redetect(req)),
    hashOpfsFile: (segments) => runCall(() => proxy.hashOpfsFile(segments)),
    prepareCsvUtf8Tmp: (req) => runCall(() => proxy.prepareCsvUtf8Tmp(req)),
    extractExcelToArrow: (req) => runCall(() => proxy.extractExcelToArrow(req)),
    cancel: () => terminate(true),
    dispose: () => terminate(false),
  };
}
