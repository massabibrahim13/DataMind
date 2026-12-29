import { Link } from '@tanstack/react-router';
import { FileSpreadsheet, FileText, Plus, Trash2, Upload } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { PageHeader } from '@/app/page';
import { loadLatestProfilesByDataset } from '@/engine/storage/commit';
import type { DatasetRecord, SourceRecord, StoredProfileRecord, VersionRecord } from '@/engine/storage/db';
import { formatBytes, useWorkspace } from '@/features/storage/workspace';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { DeleteDatasetDialog } from './DeleteDatasetDialog';

interface LibraryEntry {
  readonly dataset: DatasetRecord;
  readonly version?: VersionRecord;
  readonly source?: SourceRecord;
  readonly latestProfile?: StoredProfileRecord;
  readonly siblings: readonly DatasetRecord[];
}

export function LibraryListView() {
  const { db, ready, datasetsCount, lockState } = useWorkspace();
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<LibraryEntry | null>(null);

  const loadEntries = useCallback(async () => {
    void datasetsCount;
    setLoading(true);
    try {
      const [datasets, versions, sources, latestProfiles] = await Promise.all([
        db.datasets.orderBy('updatedAt').reverse().toArray(),
        db.versions.toArray(),
        db.sources.toArray(),
        loadLatestProfilesByDataset(db),
      ]);

      const versionById = new Map(versions.map((v) => [v.id, v]));
      const sourceById = new Map(sources.map((s) => [s.id, s]));

      const mapped: LibraryEntry[] = datasets.map((ds) => {
        const version = versionById.get(ds.headVersionId);
        const sourceId = ds.lineage[0];
        const source = sourceId ? sourceById.get(sourceId) : undefined;
        const prof = latestProfiles.get(ds.id);
        const latestProfile = prof && version && prof.versionId === version.id ? prof : undefined;
        const siblings = sourceId
          ? datasets.filter((other) => other.id !== ds.id && other.lineage.includes(sourceId))
          : [];
        return {
          dataset: ds,
          ...(version ? { version } : {}),
          ...(source ? { source } : {}),
          ...(latestProfile ? { latestProfile } : {}),
          siblings,
        };
      });
      setEntries(mapped);
    } finally {
      setLoading(false);
    }
  }, [db, datasetsCount]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader
        title="Data Library"
        context="Manage datasets stored locally in your browser's OPFS Parquet storage and IndexedDB."
        actions={
          <Button asChild size="sm" disabled={lockState === 'held-elsewhere'}>
            <Link to="/library/import" data-testid="library-import-button">
              <Plus aria-hidden />
              Import file
            </Link>
          </Button>
        }
      />

      {loading && !ready ? (
        <div className="rounded-xl border p-6 text-sm text-muted-foreground">Loading local datasets...</div>
      ) : entries.length === 0 ? (
        <div
          className="flex flex-col items-start gap-3 rounded-xl border border-dashed p-8"
          data-testid="library-empty-state"
        >
          <Upload aria-hidden className="size-7 text-primary" />
          <div className="space-y-1">
            <h2 className="font-semibold text-base">No datasets imported yet</h2>
            <p className="max-w-lg text-sm text-muted-foreground">
              Import a CSV, TSV, TXT, or Excel (.xlsx, .xlsm, .xls) file directly from your device. Every file stays in
              browser storage and is never uploaded.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button asChild size="sm">
              <Link to="/library/import" data-testid="empty-import-button">
                Import CSV or Excel file
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/">View sample datasets on Overview</Link>
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3" data-testid="library-dataset-list">
          {entries.map((entry) => {
            const { dataset, version, source, siblings } = entry;
            const isExcelSource =
              source?.detectedFormat === 'xlsx' ||
              source?.detectedFormat === 'xlsm' ||
              source?.detectedFormat === 'xls';
            const totalFailures = (version?.rejectCount ?? 0) + (version?.castFailureCount ?? 0);

            return (
              <article
                key={dataset.id}
                data-testid={`dataset-card-${dataset.id}`}
                className="flex flex-col justify-between gap-4 rounded-xl border bg-card p-4 sm:flex-row sm:items-center"
              >
                <div className="min-w-0 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    {isExcelSource ? (
                      <FileSpreadsheet aria-hidden className="size-4 shrink-0 text-primary" />
                    ) : (
                      <FileText aria-hidden className="size-4 shrink-0 text-primary" />
                    )}
                    <Link
                      to="/library/$datasetId"
                      params={{ datasetId: dataset.id }}
                      className="truncate font-semibold text-base text-foreground hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                    >
                      {dataset.name}
                    </Link>
                    {dataset.isSample && (
                      <Badge variant="info" data-testid="sample-data-badge">
                        {dataset.sampleLabel ?? 'Sample data (synthetic)'}
                      </Badge>
                    )}
                    {source && <Badge variant="outline">{source.detectedFormat.toUpperCase()}</Badge>}
                    {totalFailures > 0 && (
                      <Badge variant="warning">
                        {totalFailures} failure{totalFailures === 1 ? '' : 's'}
                      </Badge>
                    )}
                    {entry.latestProfile && (
                      <Badge
                        variant={
                          entry.latestProfile.report.summary.issueCountsBySeverity.high > 0
                            ? 'destructive'
                            : entry.latestProfile.report.summary.totalIssues > 0
                              ? 'warning'
                              : 'success'
                        }
                      >
                        Quality: {entry.latestProfile.report.summary.totalIssues} finding
                        {entry.latestProfile.report.summary.totalIssues === 1 ? '' : 's'}
                      </Badge>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    {version && (
                      <>
                        <span className="tabular-nums">
                          {version.rowCount.toLocaleString('en-US')} rows × {version.columnCount} cols
                        </span>
                        <span className="tabular-nums">Parquet: {formatBytes(version.opfsByteSize)}</span>
                        <span className="font-mono">
                          v{version.seq} · {version.rowChecksum.sha256.slice(0, 10)}...
                        </span>
                      </>
                    )}
                    {source && <span className="truncate font-mono">{source.fileName}</span>}
                    {siblings.length > 0 && (
                      <span>
                        Shares workbook with {siblings.length} other sheet{siblings.length === 1 ? '' : 's'}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 flex-wrap items-center gap-2">
                  <Button asChild size="sm" variant="outline">
                    <Link to="/library/$datasetId" params={{ datasetId: dataset.id }}>
                      Open
                    </Link>
                  </Button>
                  <Button asChild size="sm" variant="ghost">
                    <Link to="/library/$datasetId" params={{ datasetId: dataset.id }} search={{ tab: 'quality' }}>
                      Quality
                    </Link>
                  </Button>
                  {isExcelSource && source && (
                    <Button asChild size="sm" variant="ghost" disabled={lockState === 'held-elsewhere'}>
                      <Link to="/library/import" search={{ sourceId: source.id }}>
                        Import another sheet
                      </Link>
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="destructive"
                    aria-label={`Delete ${dataset.name}`}
                    disabled={lockState === 'held-elsewhere'}
                    onClick={() => setDeleteTarget(entry)}
                    data-testid={`delete-dataset-${dataset.id}`}
                  >
                    <Trash2 aria-hidden />
                    Delete
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {deleteTarget && (
        <DeleteDatasetDialog
          dataset={deleteTarget.dataset}
          {...(deleteTarget.source ? { source: deleteTarget.source } : {})}
          siblingDatasets={deleteTarget.siblings}
          {...(deleteTarget.version ? { parquetByteSize: deleteTarget.version.opfsByteSize } : {})}
          open={true}
          onOpenChange={(open) => {
            if (!open) setDeleteTarget(null);
          }}
          onDeleted={() => {
            setDeleteTarget(null);
            void loadEntries();
          }}
        />
      )}
    </div>
  );
}
