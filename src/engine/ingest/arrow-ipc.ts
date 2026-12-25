// Framework-free Arrow IPC serializer for Excel staging tables.
// Constructs UTF-8 and Int32 vectors directly from typed buffers (bypassing `vectorFromArray`,
// which relies on `new Function` JIT probes blocked under strict `script-src 'self' 'wasm-unsafe-eval'`).
import { Field, Int32, makeData, makeVector, Schema, Table, tableToIPC, Utf8, type Vector } from 'apache-arrow';
import type { ImportSpec } from './specs';

const utf8Encoder = new TextEncoder();

export interface RawStagingRow {
  readonly rowId: number;
  readonly srcRef: string;
  readonly values: readonly (string | null)[];
}

export function makeUtf8Vector(values: readonly (string | null)[]): Vector<Utf8> {
  const length = values.length;
  const encoded: Array<Uint8Array | null> = new Array(length);
  const valueOffsets = new Int32Array(length + 1);
  let totalBytes = 0;
  let nullCount = 0;

  for (let i = 0; i < length; i++) {
    valueOffsets[i] = totalBytes;
    const raw = values[i];
    if (raw === null || raw === undefined) {
      encoded[i] = null;
      nullCount++;
    } else {
      const bytes = utf8Encoder.encode(raw);
      encoded[i] = bytes;
      totalBytes += bytes.byteLength;
    }
  }
  valueOffsets[length] = totalBytes;

  const data = new Uint8Array(totalBytes);
  let writePos = 0;
  let nullBitmap: Uint8Array | undefined;
  if (nullCount > 0) {
    nullBitmap = new Uint8Array((length + 7) >> 3);
  }

  for (let i = 0; i < length; i++) {
    const bytes = encoded[i];
    if (bytes === null || bytes === undefined) continue;
    data.set(bytes, writePos);
    writePos += bytes.byteLength;
    if (nullBitmap) {
      nullBitmap[i >>> 3] = (nullBitmap[i >>> 3] ?? 0) | (1 << (i & 7));
    }
  }

  const arrowData = makeData({
    type: new Utf8(),
    offset: 0,
    length,
    nullCount,
    ...(nullBitmap ? { nullBitmap } : {}),
    valueOffsets,
    data,
  });
  return makeVector(arrowData);
}

export function buildExcelRawArrowIpc(spec: ImportSpec, rows: readonly RawStagingRow[]): Uint8Array<ArrayBuffer> {
  const fields: Field[] = [new Field('_dm_row_id', new Int32(), true), new Field('_dm_src_ref', new Utf8(), true)];

  const rowIds = new Int32Array(rows.length);
  const srcRefs: string[] = new Array(rows.length);

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    rowIds[i] = r.rowId;
    srcRefs[i] = r.srcRef;
  }

  const columns: Record<string, Vector> = {
    _dm_row_id: makeVector(rowIds),
    _dm_src_ref: makeUtf8Vector(srcRefs),
  };

  for (let colPos = 0; colPos < spec.columns.length; colPos++) {
    const col = spec.columns[colPos];
    if (!col) continue;
    const rawKey = `raw_${colPos}`;
    fields.push(new Field(rawKey, new Utf8(), true));
    const colValues: Array<string | null> = new Array(rows.length);
    for (let r = 0; r < rows.length; r++) {
      colValues[r] = rows[r]?.values[col.sourceIndex] ?? null;
    }
    columns[rawKey] = makeUtf8Vector(colValues);
  }

  const schema = new Schema(fields);
  const table = rows.length === 0 ? new Table(schema) : new Table(schema, columns);
  const ipc = tableToIPC(table, 'stream');
  const copy = new Uint8Array(ipc.byteLength);
  copy.set(ipc);
  return copy as Uint8Array<ArrayBuffer>;
}
