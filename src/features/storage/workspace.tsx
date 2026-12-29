// React workspace context owning the singleton Dexie metadata store, OPFS recovery on startup,
// single-writer Web Lock enforcement, and measured project byte usage + persistence controls.
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { recoverOnStartup } from '@/engine/storage/commit';
import { createDatabase, type DataMindDB, type DatasetRecord, DEFAULT_PROJECT_ID } from '@/engine/storage/db';
import { WriterLockController, type WriterLockState } from '@/engine/storage/lock';
import { getOpfsRoot } from '@/engine/storage/opfs';
import {
  formatStorageBytes,
  measureProjectUsage,
  type ProjectStorageUsage,
  requestPersistentStorage,
} from '@/engine/storage/quota';

const WORKSPACE_DB_NAME = 'datamind-workspace-v1';

let sharedDb: DataMindDB | null = null;
export function getWorkspaceDb(): DataMindDB {
  if (!sharedDb) sharedDb = createDatabase(WORKSPACE_DB_NAME);
  return sharedDb;
}

export type StoragePersistenceStatus = 'checking' | 'granted' | 'best-effort' | 'unavailable';

export interface WorkspaceSnapshot {
  readonly ready: boolean;
  readonly lockState: WriterLockState;
  readonly opfsAvailable: boolean;
  readonly interruptedCount: number;
  readonly datasetsCount: number;
  readonly recentDatasets: readonly DatasetRecord[];
  readonly usage: ProjectStorageUsage;
  readonly persistedState: StoragePersistenceStatus;
  readonly errorMessage?: string;
}

export interface WorkspaceContextValue extends WorkspaceSnapshot {
  readonly db: DataMindDB;
  readonly lockController: WriterLockController;
  refreshWorkspace(): Promise<void>;
  requestPersistence(): Promise<StoragePersistenceStatus>;
  dismissInterruptedNotice(): void;
}

const DEFAULT_USAGE: ProjectStorageUsage = {
  sourcesBytes: 0,
  versionsBytes: 0,
  totalBytes: 0,
  sourceCount: 0,
  datasetCount: 0,
  browserUsageCrossCheckBytes: null,
  persisted: null,
};

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export { formatStorageBytes as formatBytes };

export function WorkspaceProvider({ children }: { readonly children: ReactNode }) {
  const db = useMemo(() => getWorkspaceDb(), []);
  const lockRef = useRef<WriterLockController | null>(null);
  if (!lockRef.current) {
    lockRef.current = new WriterLockController();
  }
  const lockController = lockRef.current;

  const [state, setState] = useState<WorkspaceSnapshot>({
    ready: false,
    lockState: 'acquiring',
    opfsAvailable:
      typeof navigator !== 'undefined' &&
      'storage' in navigator &&
      typeof navigator.storage.getDirectory === 'function',
    interruptedCount: 0,
    datasetsCount: 0,
    recentDatasets: [],
    usage: DEFAULT_USAGE,
    persistedState: 'checking',
  });

  const refreshMetrics = useCallback(async () => {
    const [usage, allDatasets] = await Promise.all([
      measureProjectUsage(db, DEFAULT_PROJECT_ID),
      db.datasets.orderBy('updatedAt').reverse().toArray(),
    ]);

    const persistedState: StoragePersistenceStatus =
      usage.persisted === true ? 'granted' : usage.persisted === false ? 'best-effort' : 'unavailable';

    setState((prev) => ({
      ...prev,
      ready: true,
      datasetsCount: allDatasets.length,
      recentDatasets: allDatasets.slice(0, 5),
      usage,
      persistedState,
    }));
  }, [db]);

  useEffect(() => {
    let active = true;
    const lock = lockController;

    async function boot() {
      try {
        const lockState = await lock.acquire();
        if (!active) return;

        let interruptedCount = 0;
        let opfsAvailable = false;
        try {
          const root = await getOpfsRoot();
          opfsAvailable = true;
          if (lockState === 'active') {
            const recovery = await recoverOnStartup(db, root);
            interruptedCount = recovery.interruptedJobIds.length;
          }
        } catch {
          opfsAvailable = false;
        }

        if (!active) return;
        setState((prev) => ({
          ...prev,
          lockState,
          opfsAvailable,
          interruptedCount,
        }));
        await refreshMetrics();
      } catch (error) {
        if (!active) return;
        setState((prev) => ({
          ...prev,
          ready: true,
          lockState: 'active',
          errorMessage: error instanceof Error ? error.message : String(error),
        }));
      }
    }

    void boot();
    return () => {
      active = false;
      lock.dispose();
    };
  }, [db, lockController, refreshMetrics]);

  const requestPersistence = useCallback(async (): Promise<StoragePersistenceStatus> => {
    const granted = await requestPersistentStorage();
    const status: StoragePersistenceStatus = granted ? 'granted' : 'best-effort';
    setState((prev) => ({ ...prev, persistedState: status }));
    return status;
  }, []);

  const dismissInterruptedNotice = useCallback(() => {
    setState((prev) => ({ ...prev, interruptedCount: 0 }));
  }, []);

  const value: WorkspaceContextValue = useMemo(
    () => ({
      ...state,
      db,
      lockController,
      refreshWorkspace: refreshMetrics,
      requestPersistence,
      dismissInterruptedNotice,
    }),
    [state, db, lockController, refreshMetrics, requestPersistence, dismissInterruptedNotice],
  );

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error('useWorkspace must be used inside WorkspaceProvider');
  return ctx;
}
