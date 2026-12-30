import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PROFILE_SAMPLE_ROWS,
  formatLocalIsoDate,
  LARGE_PROFILE_ROW_THRESHOLD,
  ProfileConfigSchema,
  resolveSamplingPlan,
} from './specs';

describe('Profile specs and deterministic sampling plan', () => {
  it('uses full exact scan up to 1,000,000 rows in auto mode', () => {
    const plan = resolveSamplingPlan({
      datasetRows: LARGE_PROFILE_ROW_THRESHOLD,
      mode: 'auto',
      sampleTargetRows: DEFAULT_PROFILE_SAMPLE_ROWS,
    });
    expect(plan.mode).toBe('exact');
    expect(plan.strategy).toBe('full_scan');
    expect(plan.stride).toBe(1);
    expect(plan.sampleSize).toBe(LARGE_PROFILE_ROW_THRESHOLD);
    expect(plan.approximateDistinct).toBe(false);
    expect(plan.exactLinearMetrics).toBe(true);
  });

  it('switches to deterministic stride sampling above 1,000,000 rows in auto mode', () => {
    const plan = resolveSamplingPlan({
      datasetRows: 5_000_000,
      mode: 'auto',
      sampleTargetRows: 100_000,
    });
    expect(plan.mode).toBe('sampled');
    expect(plan.strategy).toBe('deterministic_rowid_stride');
    expect(plan.stride).toBe(50);
    expect(plan.sampleSize).toBe(100_000);
    expect(plan.approximateDistinct).toBe(true);
    expect(plan.exactLinearMetrics).toBe(true);
    expect(plan.description).toContain('100,000');
    expect(plan.description).toContain('HyperLogLog');
  });

  it('honors explicit exact override even above 1,000,000 rows', () => {
    const plan = resolveSamplingPlan({
      datasetRows: 2_000_000,
      mode: 'exact',
      sampleTargetRows: 100_000,
    });
    expect(plan.mode).toBe('exact');
    expect(plan.stride).toBe(1);
    expect(plan.approximateDistinct).toBe(false);
  });

  it('validates ISO asOfDate format and enforces <= 25 column batch size', () => {
    const ok = ProfileConfigSchema.parse({ asOfDate: '2026-12-29' });
    expect(ok.batchSize).toBe(25);
    expect(ok.keyChecks).toEqual([]);
    expect(ProfileConfigSchema.safeParse({ asOfDate: '12/29/2026' }).success).toBe(false);
    expect(ProfileConfigSchema.safeParse({ asOfDate: '2026-12-29', batchSize: 30 }).success).toBe(false);
  });

  it('formats local ISO dates without UTC drift', () => {
    expect(formatLocalIsoDate(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
});
