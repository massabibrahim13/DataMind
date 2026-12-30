// Atomic OPFS + Dexie commit protocol, startup recovery, and reference-counted deletion
// (ARCHITECTURE §6, DATA_INTEGRITY §1 I8 & §12, M1_PLAN §3 condition 5).
import type { EvidenceRecord } from '../evidence/schema';
import { migrateEvidenceRecord } from '../evidence/schema';
import { createQuotaExceededError, isQuotaExceededError } from '../ingest/errors';
import { migrateProfileReport, type ProfileReport } from '../profile/specs';
import {
  type AuditRecord,
  type DataMindDB,
  type DatasetRecord,
  ensureDefaultProject,
  type ImportSpecRecord,
  type SourceRecord,
  type StoredEvidenceRecord,
  type StoredProfileRecord,
  type VersionRecord,
} from './db';
import {
  clearDirectoryEntries,
  datasetDirSegments,
  moveOrCopyOpfsFile,
  removeOpfsEntry,
  sourceDirSegments,
  sourceOriginalSegments,
  toOpfsPath,
  versionParquetSegments,
  versionSidecarSegments,
} from './opfs';

export interface StartupRecoveryResult {
  readonly tmpEntriesSwept: number;
  readonly interruptedJobIds: readonly string[];
}

/**
 * Runs on startup: sweeps OPFS /tmp/ (safe because committed files live under /p/) and marks any
 * pending or running jobs from a closed or crashed tab as 'interrupted' (FR-WS-007).
 */
export async function recoverOnStartup(
  db: DataMindDB,
  root: FileSystemDirectoryHandle,
  now = new Date().toISOString(),
): Promise<StartupRecoveryResult> {
  await ensureDefaultProject(db, now);
  const tmpEntriesSwept = await clearDirectoryEntries(root, ['tmp']);

  const interruptedJobIds: string[] = [];
  await db.transaction('rw', db.jobs, async () => {
    const stale = await db.jobs.where('status').anyOf(['pending', 'running']).toArray();
    for (const job of stale) {
      interruptedJobIds.push(job.id);
      const label = job.kind === 'profile' ? 'Quality profiling' : 'Import';
      await db.jobs.update(job.id, {
        status: 'interrupted',
        updatedAt: now,
        errorMessage: `${label} was interrupted before it finished because the tab was closed or reloaded.`,
      });
    }
  });

  return { tmpEntriesSwept, interruptedJobIds };
}

export interface CommitImportInput {
  readonly projectId: string;
  readonly jobId?: string;
  readonly newSource?: {
    readonly source: Omit<SourceRecord, 'opfsPath'>;
    readonly tmpOriginalSegments: readonly string[];
  };
  readonly existingSourceId?: string;
  readonly importSpec: ImportSpecRecord;
  readonly dataset: DatasetRecord;
  readonly version: Omit<VersionRecord, 'opfsPath' | 'opfsByteSize' | 'sidecarPath' | 'sidecarByteSize'>;
  readonly tmpParquetSegments: readonly string[];
  readonly tmpSidecarSegments?: readonly string[];
  readonly audit: AuditRecord;
  /** Optional fault-injection hook for tests: invoked after OPFS moves, before the Dexie transaction. */
  readonly beforeDbCommit?: () => Promise<void> | void;
}

/**
 * Commits an import using the two-phase OPFS -> Dexie protocol:
 * 1. Move staged files from /tmp/ to their immutable /p/ paths (copy+delete fallback).
 * 2. Commit all metadata in one Dexie rw transaction.
 * If step 2 fails, removes any files moved during step 1 so no orphan data remains visible.
 */
export async function commitImport(
  db: DataMindDB,
  root: FileSystemDirectoryHandle,
  input: CommitImportInput,
): Promise<{ readonly sourceOpfsPath?: string; readonly versionOpfsPath: string }> {
  const movedPaths: Array<readonly string[]> = [];

  try {
    let sourceRecord: SourceRecord | undefined;
    if (input.newSource) {
      const targetOriginal = sourceOriginalSegments(input.projectId, input.newSource.source.id);
      await moveOrCopyOpfsFile(root, input.newSource.tmpOriginalSegments, targetOriginal);
      movedPaths.push(targetOriginal);
      sourceRecord = {
        ...input.newSource.source,
        opfsPath: toOpfsPath(targetOriginal),
      };
    }

    const targetParquet = versionParquetSegments(input.projectId, input.dataset.id, input.version.id);
    const pqMove = await moveOrCopyOpfsFile(root, input.tmpParquetSegments, targetParquet);
    movedPaths.push(targetParquet);

    let sidecarPath: string | undefined;
    let sidecarByteSize: number | undefined;
    if (input.tmpSidecarSegments) {
      const targetSidecar = versionSidecarSegments(input.projectId, input.dataset.id, input.version.id);
      const scMove = await moveOrCopyOpfsFile(root, input.tmpSidecarSegments, targetSidecar);
      movedPaths.push(targetSidecar);
      sidecarPath = toOpfsPath(targetSidecar);
      sidecarByteSize = scMove.byteSize;
    }

    if (input.beforeDbCommit) await input.beforeDbCommit();

    const versionRecord: VersionRecord = {
      ...input.version,
      opfsPath: toOpfsPath(targetParquet),
      opfsByteSize: pqMove.byteSize,
      ...(sidecarPath !== undefined ? { sidecarPath } : {}),
      ...(sidecarByteSize !== undefined ? { sidecarByteSize } : {}),
    };

    await db.transaction(
      'rw',
      [db.projects, db.sources, db.importSpecs, db.datasets, db.versions, db.audit, db.jobs],
      async () => {
        await ensureDefaultProject(db, input.dataset.createdAt);
        if (sourceRecord) await db.sources.put(sourceRecord);
        await db.importSpecs.put(input.importSpec);
        await db.datasets.put(input.dataset);
        await db.versions.put(versionRecord);
        await db.audit.put(input.audit);
        if (input.jobId) {
          await db.jobs.update(input.jobId, {
            status: 'completed',
            datasetId: input.dataset.id,
            ...(sourceRecord ? { sourceId: sourceRecord.id } : {}),
            updatedAt: input.version.createdAt,
          });
        }
      },
    );

    return {
      ...(sourceRecord ? { sourceOpfsPath: sourceRecord.opfsPath } : {}),
      versionOpfsPath: versionRecord.opfsPath,
    };
  } catch (error) {
    for (const segs of movedPaths) {
      await removeOpfsEntry(root, segs).catch(() => undefined);
    }
    if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
    throw error;
  }
}

export interface DeleteDatasetResult {
  readonly deletedDatasetId: string;
  readonly deletedSourceIds: readonly string[];
  readonly retainedSourceIds: readonly string[];
}

/**
 * Deletes a dataset and all of its versions/steps/audit entries. Only deletes a Source and its
 * original OPFS bytes once zero remaining datasets reference that Source (M1_PLAN condition 5).
 */
export async function deleteDatasetWithGc(
  db: DataMindDB,
  root: FileSystemDirectoryHandle,
  datasetId: string,
): Promise<DeleteDatasetResult> {
  const dataset = await db.datasets.get(datasetId);
  if (!dataset) {
    return { deletedDatasetId: datasetId, deletedSourceIds: [], retainedSourceIds: [] };
  }

  const deletedSourceIds: string[] = [];
  const retainedSourceIds: string[] = [];

  await db.transaction(
    'rw',
    [db.datasets, db.versions, db.steps, db.audit, db.profiles, db.evidence, db.importSpecs, db.sources],
    async () => {
      await db.versions.where('datasetId').equals(datasetId).delete();
      await db.steps.where('datasetId').equals(datasetId).delete();
      await db.audit.where('datasetId').equals(datasetId).delete();
      await db.profiles.where('datasetId').equals(datasetId).delete();
      await db.evidence.where('datasetId').equals(datasetId).delete();
      await db.datasets.delete(datasetId);

      for (const sourceId of dataset.lineage) {
        const remainingUsers = await db.datasets.where('lineage').equals(sourceId).count();
        if (remainingUsers === 0) {
          await db.importSpecs.where('sourceId').equals(sourceId).delete();
          await db.sources.delete(sourceId);
          deletedSourceIds.push(sourceId);
        } else {
          // Also keep only importSpecs still referenced by remaining versions of this source.
          const specs = await db.importSpecs.where('sourceId').equals(sourceId).toArray();
          for (const spec of specs) {
            const used = await db.versions.where('importSpecId').equals(spec.id).count();
            if (used === 0) await db.importSpecs.delete(spec.id);
          }
          retainedSourceIds.push(sourceId);
        }
      }
    },
  );

  await removeOpfsEntry(root, datasetDirSegments(dataset.projectId, datasetId), true);
  for (const sourceId of deletedSourceIds) {
    await removeOpfsEntry(root, sourceDirSegments(dataset.projectId, sourceId), true);
  }

  return { deletedDatasetId: datasetId, deletedSourceIds, retainedSourceIds };
}

export interface SaveCompletedProfileInput {
  readonly report: ProfileReport;
  readonly evidence: EvidenceRecord;
  readonly audit?: AuditRecord;
  readonly jobId?: string;
}

/**
 * Atomically saves a validated, completed ProfileReport alongside its EvidenceRecord
 * (and optional AuditRecord) in one Dexie transaction. Historical reports for the same
 * dataset/version are preserved by distinct `report.id`. Incomplete or cancelled runs
 * must never call this function.
 */
export async function saveCompletedProfileReport(
  db: DataMindDB,
  input: SaveCompletedProfileInput,
): Promise<{ readonly profile: StoredProfileRecord; readonly evidence: StoredEvidenceRecord }> {
  const validReport = migrateProfileReport(input.report);
  const validEvidence = migrateEvidenceRecord(input.evidence);

  const profileRow: StoredProfileRecord = {
    id: validReport.id,
    datasetId: validReport.datasetId,
    versionId: validReport.versionId,
    versionSeq: validReport.versionSeq,
    rowChecksum: validReport.rowChecksum.sha256,
    asOfDate: validReport.asOfDate,
    createdAt: validReport.createdAt,
    report: validReport,
  };

  const evidenceRow: StoredEvidenceRecord = {
    id: validEvidence.id,
    datasetId: validEvidence.dataset.datasetId,
    versionId: validEvidence.dataset.versionId,
    kind: validEvidence.kind,
    createdAt: validEvidence.createdAt,
    record: validEvidence,
  };

  try {
    await db.transaction('rw', [db.profiles, db.evidence, db.audit, db.jobs], async () => {
      await db.profiles.put(profileRow);
      await db.evidence.put(evidenceRow);
      if (input.audit) await db.audit.put(input.audit);
      if (input.jobId) {
        await db.jobs.update(input.jobId, {
          status: 'completed',
          datasetId: validReport.datasetId,
          updatedAt: validReport.createdAt,
        });
      }
    });
    return { profile: profileRow, evidence: evidenceRow };
  } catch (error) {
    if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
    throw error;
  }
}

export async function listProfilesForVersion(
  db: DataMindDB,
  datasetId: string,
  versionId: string,
): Promise<readonly StoredProfileRecord[]> {
  const rows = await db.profiles.where('[datasetId+versionId]').equals([datasetId, versionId]).toArray();
  return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function loadLatestProfileForVersion(
  db: DataMindDB,
  datasetId: string,
  versionId: string,
  expectedRowChecksum?: string,
): Promise<StoredProfileRecord | null> {
  const rows = await listProfilesForVersion(db, datasetId, versionId);
  if (rows.length === 0) return null;
  if (expectedRowChecksum) {
    const matched = rows.find((r) => r.rowChecksum === expectedRowChecksum);
    return matched ?? null;
  }
  return rows[0] ?? null;
}

export async function loadLatestProfilesByDataset(db: DataMindDB): Promise<ReadonlyMap<string, StoredProfileRecord>> {
  const all = await db.profiles.toArray();
  const byDataset = new Map<string, StoredProfileRecord>();
  for (const row of all) {
    const prev = byDataset.get(row.datasetId);
    if (!prev || row.createdAt.localeCompare(prev.createdAt) > 0) {
      byDataset.set(row.datasetId, row);
    }
  }
  return byDataset;
}
