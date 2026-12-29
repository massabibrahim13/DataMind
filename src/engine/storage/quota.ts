// App-level storage accounting and persistence helpers (ARCHITECTURE §6, FR-WS-002, FR-WS-003).
// Never exposes navigator.storage.estimate().quota as real disk capacity (Chromium static quota).
import type { DataMindDB } from './db';

export interface ProjectStorageUsage {
  readonly sourcesBytes: number;
  readonly versionsBytes: number;
  readonly totalBytes: number;
  readonly sourceCount: number;
  readonly datasetCount: number;
  readonly browserUsageCrossCheckBytes: number | null;
  readonly persisted: boolean | null;
}

export async function measureProjectUsage(db: DataMindDB, projectId: string): Promise<ProjectStorageUsage> {
  const sources = await db.sources.where('projectId').equals(projectId).toArray();
  const datasets = await db.datasets.where('projectId').equals(projectId).toArray();

  const sourcesBytes = sources.reduce((sum, s) => sum + s.byteSize, 0);
  let versionsBytes = 0;
  for (const ds of datasets) {
    const versions = await db.versions.where('datasetId').equals(ds.id).toArray();
    for (const v of versions) {
      versionsBytes += v.opfsByteSize + (v.sidecarByteSize ?? 0);
    }
  }

  let browserUsageCrossCheckBytes: number | null = null;
  if (typeof navigator !== 'undefined' && typeof navigator.storage?.estimate === 'function') {
    try {
      const est = await navigator.storage.estimate();
      if (typeof est.usage === 'number') browserUsageCrossCheckBytes = est.usage;
    } catch {
      browserUsageCrossCheckBytes = null;
    }
  }

  let persisted: boolean | null = null;
  if (typeof navigator !== 'undefined' && typeof navigator.storage?.persisted === 'function') {
    try {
      persisted = await navigator.storage.persisted();
    } catch {
      persisted = null;
    }
  }

  return {
    sourcesBytes,
    versionsBytes,
    totalBytes: sourcesBytes + versionsBytes,
    sourceCount: sources.length,
    datasetCount: datasets.length,
    browserUsageCrossCheckBytes,
    persisted,
  };
}

export async function requestPersistentStorage(): Promise<boolean> {
  if (typeof navigator === 'undefined' || typeof navigator.storage?.persist !== 'function') {
    return false;
  }
  try {
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export function formatStorageBytes(bytes: number): string {
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  if (bytes < 1_000_000_000) return `${(bytes / 1_000_000).toFixed(1)} MB`;
  return `${(bytes / 1_000_000_000).toFixed(2)} GB`;
}
