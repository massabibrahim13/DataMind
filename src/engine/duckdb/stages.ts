// Load stages with a timeout on every one. M0 showed that a blocked engine request can hang without an error
// (FEASIBILITY §3), so no stage may wait forever.

export const LOAD_STAGES = [
  'service-worker',
  'engine-download',
  'instantiate',
  'open',
  'connect',
  'version',
  'parquet',
] as const;

export type LoadStage = (typeof LOAD_STAGES)[number];

/**
 * Hang detectors, not performance targets. engine-download covers a cold 5.2 MB brotli transfer of the 32.7 MiB
 * wasm on a slow connection. The other stages took well under a second each in M0.
 */
export const STAGE_TIMEOUT_MS: Readonly<Record<LoadStage, number>> = {
  'service-worker': 15_000,
  'engine-download': 120_000,
  instantiate: 60_000,
  open: 30_000,
  connect: 15_000,
  version: 15_000,
  parquet: 30_000,
};

export const STAGE_LABEL: Readonly<Record<LoadStage, string>> = {
  'service-worker': 'Starting the engine loader',
  'engine-download': 'Downloading the analysis engine',
  instantiate: 'Compiling the analysis engine',
  open: 'Opening the database',
  connect: 'Connecting to the database',
  version: 'Checking the engine version',
  parquet: 'Loading the Parquet extension',
};

export type EngineLoadErrorKind = 'timeout' | 'failed' | 'aborted';

export class EngineLoadError extends Error {
  readonly stage: LoadStage;
  readonly kind: EngineLoadErrorKind;

  constructor(stage: LoadStage, kind: EngineLoadErrorKind, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EngineLoadError';
    this.stage = stage;
    this.kind = kind;
  }
}

export function describeError(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

/**
 * Runs one stage. Rejects with EngineLoadError when the task fails, when it runs longer than `timeoutMs`, or when
 * `signal` aborts. The task itself is not cancelled: the caller terminates the engine on any rejection.
 */
export function runStage<T>(
  stage: LoadStage,
  timeoutMs: number,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(new EngineLoadError(stage, 'aborted', 'Engine loading was cancelled.'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup();
      reject(new EngineLoadError(stage, 'aborted', 'Engine loading was cancelled.'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new EngineLoadError(
          stage,
          'timeout',
          `${STAGE_LABEL[stage]} did not finish within ${Math.round(timeoutMs / 1000)} s.`,
        ),
      );
    }, timeoutMs);
    function cleanup() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    let pending: Promise<T>;
    try {
      pending = task();
    } catch (error) {
      pending = Promise.reject(error);
    }
    pending.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(
          error instanceof EngineLoadError
            ? error
            : new EngineLoadError(stage, 'failed', `${STAGE_LABEL[stage]} failed: ${describeError(error)}`, {
                cause: error,
              }),
        );
      },
    );
  });
}
