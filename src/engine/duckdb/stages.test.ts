import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EngineLoadError, runStage } from './stages';

describe('runStage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('resolves with the task value', async () => {
    await expect(runStage('open', 1_000, async () => 42)).resolves.toBe(42);
  });

  it('rejects with a timeout naming the stage when the task hangs', async () => {
    const pending = runStage('instantiate', 5_000, () => new Promise<never>(() => {}));
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'EngineLoadError',
      stage: 'instantiate',
      kind: 'timeout',
      message: 'Compiling the analysis engine did not finish within 5 s.',
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
  });

  it('does not time out a task that finishes just before the limit', async () => {
    const pending = runStage('open', 1_000, () => new Promise<string>((r) => setTimeout(() => r('ok'), 999)));
    await vi.advanceTimersByTimeAsync(999);
    await expect(pending).resolves.toBe('ok');
  });

  it('wraps a failure with the stage label and keeps the cause', async () => {
    const cause = new Error('function signature mismatch');
    const error = await runStage('parquet', 1_000, () => Promise.reject(cause)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EngineLoadError);
    expect(error).toMatchObject({ stage: 'parquet', kind: 'failed' });
    expect((error as Error).message).toBe('Loading the Parquet extension failed: function signature mismatch');
    expect((error as Error).cause).toBe(cause);
  });

  it('treats a synchronous throw as a failure of the stage', async () => {
    await expect(
      runStage('instantiate', 1_000, () => {
        throw new Error('worker-src blocked');
      }),
    ).rejects.toMatchObject({ stage: 'instantiate', kind: 'failed' });
  });

  it('passes an EngineLoadError from an inner stage through unchanged', async () => {
    const inner = new EngineLoadError('version', 'failed', 'inner');
    await expect(runStage('open', 1_000, () => Promise.reject(inner))).rejects.toBe(inner);
  });

  it('rejects as aborted when the signal aborts mid-stage', async () => {
    const controller = new AbortController();
    const pending = runStage('engine-download', 60_000, () => new Promise<never>(() => {}), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ stage: 'engine-download', kind: 'aborted' });
  });

  it('does not start the task when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const task = vi.fn(async () => 1);
    await expect(runStage('open', 1_000, task, controller.signal)).rejects.toMatchObject({ kind: 'aborted' });
    expect(task).not.toHaveBeenCalled();
  });

  it('clears its timer after success, so no late timeout fires', async () => {
    await runStage('connect', 1_000, async () => 'done');
    expect(vi.getTimerCount()).toBe(0);
  });
});
