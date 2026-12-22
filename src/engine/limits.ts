// Single source of truth for dataset size tiers and hard limits (ARCHITECTURE §9.2, DECISIONS ADR-023).
// Never increase these numbers without benchmark measurements and product-owner approval.

export const BYTES_PER_MB = 1_000_000;
export const BYTES_PER_GB = 1_000_000_000;
export const LOW_RAM_THRESHOLD_GB = 8;

export const DATASET_LIMITS = {
  csv: {
    comfortable: {
      maxRows: 1_000_000,
      maxBytes: 100 * BYTES_PER_MB,
    },
    large: {
      maxRows: 5_000_000,
      maxBytes: 400 * BYTES_PER_MB,
      maxCells: 60_000_000,
    },
  },
  excel: {
    comfortable: {
      maxCells: 1_000_000,
      maxBytes: 10 * BYTES_PER_MB,
    },
    large: {
      maxCells: 8_000_000,
      maxBytes: 100 * BYTES_PER_MB,
    },
  },
  zip: {
    maxCompressionRatio: 200,
    maxUncompressedBytes: 1 * BYTES_PER_GB,
  },
} as const;

export type SizeTier = 'comfortable' | 'large';

export interface LimitCheckResult {
  readonly accepted: boolean;
  readonly tier?: SizeTier;
  readonly reason?: string;
}

export function classifyCsvSize(estimate: {
  readonly bytes: number;
  readonly rows?: number;
  readonly cells?: number;
}): LimitCheckResult {
  const { bytes, rows = 0, cells = 0 } = estimate;
  const { comfortable, large } = DATASET_LIMITS.csv;

  if (bytes > large.maxBytes) {
    return {
      accepted: false,
      reason: `File size (${formatMegabytes(bytes)}) exceeds the 400 MB limit for CSV and text files.`,
    };
  }
  if (rows > large.maxRows) {
    return {
      accepted: false,
      reason: `Row count (${rows.toLocaleString('en-US')}) exceeds the 5,000,000-row limit.`,
    };
  }
  if (cells > large.maxCells) {
    return {
      accepted: false,
      reason: `Cell count (${cells.toLocaleString('en-US')}) exceeds the 60,000,000-cell limit.`,
    };
  }

  const isComfortable = bytes <= comfortable.maxBytes && rows <= comfortable.maxRows;
  return { accepted: true, tier: isComfortable ? 'comfortable' : 'large' };
}

export function classifyExcelSize(estimate: { readonly bytes: number; readonly cells?: number }): LimitCheckResult {
  const { bytes, cells = 0 } = estimate;
  const { comfortable, large } = DATASET_LIMITS.excel;

  if (bytes > large.maxBytes) {
    return {
      accepted: false,
      reason: `Workbook size (${formatMegabytes(bytes)}) exceeds the 100 MB limit for Excel files.`,
    };
  }
  if (cells > large.maxCells) {
    return {
      accepted: false,
      reason: `Sheet cell count (${cells.toLocaleString('en-US')}) exceeds the 8,000,000-cell limit.`,
    };
  }

  const isComfortable = bytes <= comfortable.maxBytes && cells <= comfortable.maxCells;
  return { accepted: true, tier: isComfortable ? 'comfortable' : 'large' };
}

export function formatMegabytes(bytes: number): string {
  return `${(bytes / BYTES_PER_MB).toFixed(1)} MB`;
}
