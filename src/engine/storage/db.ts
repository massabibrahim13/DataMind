// Dexie schema v2 for DataMind local metadata (ARCHITECTURE §6, DATA_INTEGRITY §2).
// Framework-free: no React or DOM imports.
import Dexie, { type Table } from 'dexie';
import type { EvidenceRecord } from '../evidence/schema';
import type { FileFormat, ImportSpec, ImportWarning, SizeTier } from '../ingest/specs';
import type { ProfileReport } from '../profile/specs';

export const DEFAULT_PROJECT_ID = 'default';
export const DEFAULT_PROJECT_NAME = 'Default project';

export interface ProjectRecord {
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SourceRecord {
  readonly id: string;
  readonly projectId: string;
  readonly fileName: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly detectedFormat: FileFormat;
  readonly uploadedAt: string;
  readonly opfsPath: string;
}

export interface ImportSpecRecord {
  readonly id: string;
  readonly sourceId: string;
  readonly specVersion: 1;
  readonly spec: ImportSpec;
  readonly createdAt: string;
}

export interface DatasetRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly headVersionId: string;
  readonly lineage: readonly string[];
  readonly isSample: boolean;
  readonly sampleLabel?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface VersionColumnSchema {
  readonly name: string;
  readonly originalHeader: string;
  readonly type: string;
  readonly sqlType?: string;
  readonly role: string;
  readonly defaultAggregation: string;
  readonly unit?: string;
  readonly format?: string;
}

export interface VersionRecord {
  readonly id: string;
  readonly datasetId: string;
  readonly seq: number;
  readonly parentVersionId: string | null;
  readonly importSpecId: string;
  readonly stepId: string | null;
  readonly schema: readonly VersionColumnSchema[];
  readonly rowCount: number;
  readonly columnCount: number;
  readonly rejectCount: number;
  readonly castFailureCount: number;
  readonly castFailuresByColumn: Readonly<Record<string, number>>;
  readonly warnings: readonly ImportWarning[];
  readonly tier: SizeTier;
  readonly rowChecksum: {
    readonly format: 'dm-rowsha256-v1';
    readonly sha256: string;
  };
  readonly engine: {
    readonly app: string;
    readonly duckdb: string;
  };
  readonly materialized: boolean;
  readonly opfsPath: string;
  readonly opfsByteSize: number;
  readonly sidecarPath?: string;
  readonly sidecarByteSize?: number;
  readonly createdAt: string;
}

export interface StepRecord {
  readonly id: string;
  readonly datasetId: string;
  readonly versionId: string;
  readonly type: string;
  readonly riskClass: 'low' | 'medium' | 'high';
  readonly params: Record<string, unknown>;
  readonly createdAt: string;
}

export type AuditAction = 'import' | 'profile' | 'apply' | 'undo' | 'redo' | 'replay' | 'export' | 'delete' | 'verify';

export interface AuditRecord {
  readonly id: string;
  readonly datasetId: string;
  readonly at: string;
  readonly action: AuditAction;
  readonly versionFrom: string | null;
  readonly versionTo: string | null;
  readonly details: string;
}

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';

export interface JobRecord {
  readonly id: string;
  readonly projectId: string;
  readonly kind: 'import' | 'profile';
  readonly status: JobStatus;
  readonly sourceId?: string;
  readonly datasetId?: string;
  readonly tmpPaths: readonly string[];
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly errorMessage?: string;
}

export interface StoredProfileRecord {
  readonly id: string;
  readonly datasetId: string;
  readonly versionId: string;
  readonly versionSeq: number;
  readonly rowChecksum: string;
  readonly asOfDate: string;
  readonly createdAt: string;
  readonly report: ProfileReport;
}

export interface StoredEvidenceRecord {
  readonly id: string;
  readonly datasetId: string;
  readonly versionId: string;
  readonly kind: EvidenceRecord['kind'];
  readonly createdAt: string;
  readonly record: EvidenceRecord;
}

export class DataMindDB extends Dexie {
  projects!: Table<ProjectRecord, string>;
  sources!: Table<SourceRecord, string>;
  importSpecs!: Table<ImportSpecRecord, string>;
  datasets!: Table<DatasetRecord, string>;
  versions!: Table<VersionRecord, string>;
  steps!: Table<StepRecord, string>;
  audit!: Table<AuditRecord, string>;
  jobs!: Table<JobRecord, string>;
  profiles!: Table<StoredProfileRecord, string>;
  evidence!: Table<StoredEvidenceRecord, string>;

  constructor(name = 'datamind-db') {
    super(name);
    this.version(1).stores({
      projects: 'id, createdAt',
      sources: 'id, projectId, sha256, uploadedAt',
      importSpecs: 'id, sourceId, createdAt',
      datasets: 'id, projectId, *lineage, isSample, updatedAt',
      versions: 'id, datasetId, [datasetId+seq], importSpecId, createdAt',
      steps: 'id, datasetId, versionId, createdAt',
      audit: 'id, datasetId, at, action',
      jobs: 'id, projectId, status, updatedAt',
    });
    this.version(2).stores({
      projects: 'id, createdAt',
      sources: 'id, projectId, sha256, uploadedAt',
      importSpecs: 'id, sourceId, createdAt',
      datasets: 'id, projectId, *lineage, isSample, updatedAt',
      versions: 'id, datasetId, [datasetId+seq], importSpecId, createdAt',
      steps: 'id, datasetId, versionId, createdAt',
      audit: 'id, datasetId, at, action',
      jobs: 'id, projectId, status, updatedAt',
      profiles: 'id, datasetId, versionId, [datasetId+versionId], createdAt',
      evidence: 'id, datasetId, versionId, kind, createdAt',
    });
  }
}

export function createDatabase(name = 'datamind-db'): DataMindDB {
  return new DataMindDB(name);
}

export async function ensureDefaultProject(db: DataMindDB, now = new Date().toISOString()): Promise<ProjectRecord> {
  return db.transaction('rw', db.projects, async () => {
    const existing = await db.projects.get(DEFAULT_PROJECT_ID);
    if (existing) return existing;
    const project: ProjectRecord = {
      id: DEFAULT_PROJECT_ID,
      name: DEFAULT_PROJECT_NAME,
      createdAt: now,
      updatedAt: now,
    };
    await db.projects.put(project);
    return project;
  });
}
