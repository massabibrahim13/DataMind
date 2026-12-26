// Minimal structural DuckDB database and connection interfaces shared between browser OPFS and Node tests.
import type { Table } from 'apache-arrow';

export interface DuckDbArrowTable {
  readonly numRows: number;
  toArray(): Array<{ toJSON(): Record<string, unknown> }>;
  getChild(name: string): { get(index: number): unknown } | null;
}

export interface DuckDbArrowStream {
  [Symbol.asyncIterator](): AsyncIterator<DuckDbRecordBatch>;
}

export interface DuckDbRecordBatch {
  readonly numRows: number;
  getChild(name: string): { get(index: number): unknown } | null;
}

export interface IngestDuckDbConnection {
  query(sql: string): Promise<DuckDbArrowTable>;
  send?(sql: string, allowStreamResult?: boolean): Promise<DuckDbArrowStream>;
  insertArrowFromIPCStream?(
    buffer: Uint8Array,
    options: { readonly name: string; readonly schema?: string; readonly create?: boolean },
  ): Promise<void>;
  insertArrowTable?(
    table: Table,
    options: { readonly name: string; readonly schema?: string; readonly create?: boolean },
  ): Promise<void>;
  close(): Promise<unknown>;
}

export interface IngestDuckDb {
  connect(): Promise<IngestDuckDbConnection>;
  registerOPFSFileName?(name: string): Promise<void>;
  registerFileBuffer?(name: string, buffer: Uint8Array): Promise<void>;
  dropFile?(name: string): Promise<unknown>;
  flushFiles?(): Promise<unknown>;
  copyFileToBuffer?(name: string): Promise<Uint8Array>;
}

const dbOpQueues = new WeakMap<object, Promise<void>>();

/**
 * Serializes OPFS-backed DuckDB file registrations, queries, and deletions per database instance
 * so overlapping grid fetches or concurrent dataset deletion never unlink or drop an open OPFS handle.
 */
export async function runWithDuckDbLock<T>(db: object | null | undefined, task: () => Promise<T>): Promise<T> {
  if (!db) return task();
  const prev = dbOpQueues.get(db) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(
    () => gate,
    () => gate,
  );
  dbOpQueues.set(db, chained);
  await prev;
  try {
    return await task();
  } finally {
    release();
    if (dbOpQueues.get(db) === chained) {
      dbOpQueues.delete(db);
    }
  }
}

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqlIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
