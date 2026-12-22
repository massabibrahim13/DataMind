// OPFS path layout and file operations for DataMind (ARCHITECTURE §6, DATA_INTEGRITY §12).
// Framework-free: no React or DOM imports.
import { createQuotaExceededError, isQuotaExceededError } from '../ingest/errors';

export function sourceDirSegments(projectId: string, sourceId: string): readonly string[] {
  return ['p', projectId, 'src', sourceId];
}

export function sourceOriginalSegments(projectId: string, sourceId: string): readonly string[] {
  return ['p', projectId, 'src', sourceId, 'original'];
}

export function datasetDirSegments(projectId: string, datasetId: string): readonly string[] {
  return ['p', projectId, 'ds', datasetId];
}

export function versionParquetSegments(projectId: string, datasetId: string, versionId: string): readonly string[] {
  return ['p', projectId, 'ds', datasetId, 'v', `${versionId}.parquet`];
}

export function versionSidecarSegments(projectId: string, datasetId: string, versionId: string): readonly string[] {
  return ['p', projectId, 'ds', datasetId, 'v', `${versionId}.sidecar.parquet`];
}

export function tmpFileSegments(name: string): readonly string[] {
  return ['tmp', name];
}

export function toOpfsPath(segments: readonly string[]): string {
  return `/${segments.join('/')}`;
}

export function toDuckDbOpfsUri(segments: readonly string[]): string {
  return `opfs://${segments.join('/')}`;
}

export async function getOpfsRoot(): Promise<FileSystemDirectoryHandle> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    throw new Error('Origin Private File System (OPFS) is unavailable in this environment.');
  }
  return navigator.storage.getDirectory();
}

export async function ensureDirectory(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
): Promise<FileSystemDirectoryHandle> {
  let dir = root;
  for (const seg of segments) {
    dir = await dir.getDirectoryHandle(seg, { create: true });
  }
  return dir;
}

export async function getFileHandleAt(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
  create = false,
): Promise<FileSystemFileHandle> {
  if (segments.length === 0) throw new Error('OPFS file path cannot be empty.');
  const dirSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1] ?? '';
  let dir = root;
  for (const seg of dirSegments) {
    dir = await dir.getDirectoryHandle(seg, { create });
  }
  return dir.getFileHandle(fileName, { create });
}

export async function writeBytesToOpfs(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
  data: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array<ArrayBuffer>>,
): Promise<number> {
  try {
    const fh = await getFileHandleAt(root, segments, true);
    const writable = await fh.createWritable();
    let written = 0;
    try {
      if (data instanceof Uint8Array) {
        await writable.write(data);
        written = data.byteLength;
      } else {
        const reader = data.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await writable.write(value);
          written += value.byteLength;
        }
      }
      await writable.close();
      return written;
    } catch (error) {
      await writable.abort().catch(() => undefined);
      throw error;
    }
  } catch (error) {
    if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
    throw error;
  }
}

export async function getOpfsFileSize(root: FileSystemDirectoryHandle, segments: readonly string[]): Promise<number> {
  const fh = await getFileHandleAt(root, segments, false);
  const file = await fh.getFile();
  return file.size;
}

export async function removeOpfsEntry(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
  recursive = false,
): Promise<void> {
  if (segments.length === 0) return;
  let dir = root;
  try {
    for (const seg of segments.slice(0, -1)) {
      dir = await dir.getDirectoryHandle(seg, { create: false });
    }
    const target = segments[segments.length - 1];
    if (target) await dir.removeEntry(target, { recursive });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }
}

export async function clearDirectoryEntries(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
): Promise<number> {
  let dir = root;
  try {
    for (const seg of segments) {
      dir = await dir.getDirectoryHandle(seg, { create: false });
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return 0;
    throw error;
  }
  let removed = 0;
  const entries = (dir as unknown as { keys(): AsyncIterableIterator<string> }).keys();
  const names: string[] = [];
  for await (const name of entries) names.push(name);
  for (const name of names) {
    await dir.removeEntry(name, { recursive: true });
    removed += 1;
  }
  return removed;
}

export type MoveMethod = 'move' | 'copy-delete';

/**
 * Moves a file within OPFS using FileSystemFileHandle.move() when supported, falling back to
 * streaming copy + delete if move() is absent or fails (M1_PLAN §4.1 step 1, U9).
 */
export async function moveOrCopyOpfsFile(
  root: FileSystemDirectoryHandle,
  fromSegments: readonly string[],
  toSegments: readonly string[],
): Promise<{ readonly method: MoveMethod; readonly byteSize: number }> {
  const fromName = fromSegments[fromSegments.length - 1];
  const toName = toSegments[toSegments.length - 1];
  if (!fromName || !toName) throw new Error('Source and destination paths must include file names.');

  const fromHandle = await getFileHandleAt(root, fromSegments, false);
  const destDir = await ensureDirectory(root, toSegments.slice(0, -1));

  type MovableHandle = FileSystemFileHandle & {
    move?: (destination: FileSystemDirectoryHandle, newName?: string) => Promise<void>;
  };
  const movable = fromHandle as MovableHandle;

  if (typeof movable.move === 'function') {
    try {
      await movable.move(destDir, toName);
      const moved = await destDir.getFileHandle(toName, { create: false });
      return { method: 'move', byteSize: (await moved.getFile()).size };
    } catch (error) {
      if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
      // Fall through to copy + delete if move() throws (e.g. cross-directory or browser restriction).
    }
  }

  try {
    const file = await fromHandle.getFile();
    const byteSize = file.size;
    const destHandle = await destDir.getFileHandle(toName, { create: true });
    const writable = await destHandle.createWritable();
    try {
      const reader = file.stream().getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writable.write(value);
      }
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => undefined);
      await destDir.removeEntry(toName).catch(() => undefined);
      throw error;
    }
    await removeOpfsEntry(root, fromSegments);
    return { method: 'copy-delete', byteSize };
  } catch (error) {
    if (isQuotaExceededError(error)) throw createQuotaExceededError(error);
    throw error;
  }
}

export async function measureOpfsDirBytes(
  root: FileSystemDirectoryHandle,
  segments: readonly string[],
): Promise<number> {
  let dir = root;
  try {
    for (const seg of segments) {
      dir = await dir.getDirectoryHandle(seg, { create: false });
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return 0;
    throw error;
  }
  return sumDirectoryBytes(dir);
}

async function sumDirectoryBytes(dir: FileSystemDirectoryHandle): Promise<number> {
  let total = 0;
  const iterable = dir as unknown as {
    values(): AsyncIterableIterator<FileSystemFileHandle | FileSystemDirectoryHandle>;
  };
  for await (const handle of iterable.values()) {
    if (handle.kind === 'file') {
      const file = await handle.getFile();
      total += file.size;
    } else {
      total += await sumDirectoryBytes(handle);
    }
  }
  return total;
}
