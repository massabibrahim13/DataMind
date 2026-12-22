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
  copyFileToBuffer?(name: string): Promise<Uint8Array>;
}

export function sqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

export function sqlIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}
