import { useState } from 'react';
import { getLoadedEngine } from '@/app/engine';
import { runWithDuckDbLock } from '@/engine/ingest/duckdb-types';
import { deleteDatasetWithGc } from '@/engine/storage/commit';
import type { DatasetRecord, SourceRecord } from '@/engine/storage/db';
import { getOpfsRoot, toDuckDbOpfsUri, versionParquetSegments, versionSidecarSegments } from '@/engine/storage/opfs';
import { formatBytes, useWorkspace } from '@/features/storage/workspace';
import { Button } from '@/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/ui/dialog';

export function DeleteDatasetDialog({
  dataset,
  source,
  siblingDatasets,
  parquetByteSize,
  open,
  onOpenChange,
  onDeleted,
}: {
  readonly dataset: DatasetRecord;
  readonly source?: SourceRecord;
  readonly siblingDatasets: readonly DatasetRecord[];
  readonly parquetByteSize?: number;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onDeleted: () => void;
}) {
  const { db, refreshWorkspace } = useWorkspace();
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirmDelete() {
    setDeleting(true);
    setError(null);
    try {
      const root = await getOpfsRoot();
      const loaded = getLoadedEngine();
      await runWithDuckDbLock(loaded?.db, async () => {
        if (loaded?.db) {
          const dbHandle = loaded.db as unknown as {
            dropFile?(name: string): Promise<unknown>;
            flushFiles?(): Promise<unknown>;
          };
          const versions = await db.versions.where('datasetId').equals(dataset.id).toArray();
          for (const v of versions) {
            await dbHandle
              .dropFile?.(toDuckDbOpfsUri(versionParquetSegments(dataset.projectId, dataset.id, v.id)))
              .catch(() => undefined);
            await dbHandle
              .dropFile?.(toDuckDbOpfsUri(versionSidecarSegments(dataset.projectId, dataset.id, v.id)))
              .catch(() => undefined);
          }
          await dbHandle.flushFiles?.().catch(() => undefined);
        }
        await deleteDatasetWithGc(db, root, dataset.id);
      });
      await refreshWorkspace();
      onOpenChange(false);
      onDeleted();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="delete-dataset-dialog">
        <DialogHeader>
          <DialogTitle>Delete “{dataset.name}”?</DialogTitle>
          <DialogDescription>
            This permanently deletes this dataset’s imported Parquet data
            {parquetByteSize !== undefined ? ` (${formatBytes(parquetByteSize)})` : ''} and history from local browser
            storage.
          </DialogDescription>
        </DialogHeader>

        {source && (
          <div className="rounded-lg border bg-muted/40 p-3 text-sm" data-testid="delete-source-impact">
            {siblingDatasets.length > 0 ? (
              <p>
                Original file <span className="font-mono text-xs">{source.fileName}</span> is still referenced by{' '}
                {siblingDatasets.length} other sheet dataset{siblingDatasets.length === 1 ? '' : 's'} (
                {siblingDatasets.map((d) => d.name).join(', ')}) and will be kept.
              </p>
            ) : (
              <p>
                No other datasets reference <span className="font-mono text-xs">{source.fileName}</span> (
                {formatBytes(source.byteSize)}), so the stored original file will also be removed cleanly.
              </p>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={deleting}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            onClick={() => void handleConfirmDelete()}
            disabled={deleting}
            data-testid="confirm-delete-dataset"
          >
            {deleting ? 'Deleting...' : 'Delete dataset'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
