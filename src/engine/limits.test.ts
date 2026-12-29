import { describe, expect, it } from 'vitest';
import { BYTES_PER_GB, BYTES_PER_MB, classifyCsvSize, classifyExcelSize, DATASET_LIMITS } from './limits';

describe('DATASET_LIMITS', () => {
  it('keeps the exact approved limits from ARCHITECTURE §9.2', () => {
    expect(DATASET_LIMITS.csv.comfortable).toEqual({ maxRows: 1_000_000, maxBytes: 100 * BYTES_PER_MB });
    expect(DATASET_LIMITS.csv.large).toEqual({
      maxRows: 5_000_000,
      maxBytes: 400 * BYTES_PER_MB,
      maxCells: 60_000_000,
    });
    expect(DATASET_LIMITS.excel.comfortable).toEqual({ maxCells: 1_000_000, maxBytes: 10 * BYTES_PER_MB });
    expect(DATASET_LIMITS.excel.large).toEqual({ maxCells: 8_000_000, maxBytes: 100 * BYTES_PER_MB });
    expect(DATASET_LIMITS.zip).toEqual({ maxCompressionRatio: 200, maxUncompressedBytes: 1 * BYTES_PER_GB });
  });

  it('classifies CSV boundaries accurately across comfortable, large and over-limit', () => {
    expect(classifyCsvSize({ bytes: 100 * BYTES_PER_MB, rows: 1_000_000, cells: 12_000_000 })).toEqual({
      accepted: true,
      tier: 'comfortable',
    });
    expect(classifyCsvSize({ bytes: 100 * BYTES_PER_MB + 1, rows: 1_000_000, cells: 12_000_000 })).toEqual({
      accepted: true,
      tier: 'large',
    });
    expect(classifyCsvSize({ bytes: 400 * BYTES_PER_MB, rows: 5_000_000, cells: 60_000_000 })).toEqual({
      accepted: true,
      tier: 'large',
    });
    expect(classifyCsvSize({ bytes: 400 * BYTES_PER_MB + 1, rows: 100 })).toMatchObject({ accepted: false });
    expect(classifyCsvSize({ bytes: 1_000, rows: 5_000_001 })).toMatchObject({ accepted: false });
    expect(classifyCsvSize({ bytes: 1_000, rows: 1_000_000, cells: 60_000_001 })).toMatchObject({ accepted: false });
  });

  it('classifies Excel boundaries accurately across comfortable, large and over-limit', () => {
    expect(classifyExcelSize({ bytes: 10 * BYTES_PER_MB, cells: 1_000_000 })).toEqual({
      accepted: true,
      tier: 'comfortable',
    });
    expect(classifyExcelSize({ bytes: 10 * BYTES_PER_MB + 1, cells: 1_000_000 })).toEqual({
      accepted: true,
      tier: 'large',
    });
    expect(classifyExcelSize({ bytes: 100 * BYTES_PER_MB, cells: 8_000_000 })).toEqual({
      accepted: true,
      tier: 'large',
    });
    expect(classifyExcelSize({ bytes: 100 * BYTES_PER_MB + 1, cells: 1_000 })).toMatchObject({ accepted: false });
    expect(classifyExcelSize({ bytes: 1_000, cells: 8_000_001 })).toMatchObject({ accepted: false });
  });
});
