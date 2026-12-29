import { Link, useNavigate } from '@tanstack/react-router';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Copy,
  FileSpreadsheet,
  Info,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { getLoadedEngine, useEngineState } from '@/app/engine';
import type { IngestDuckDb, IngestDuckDbConnection } from '@/engine/ingest/duckdb-types';
import {
  type ReplayResult,
  replayImportSpec,
  type VerifyIntegrityResult,
  verifyVersionIntegrity,
} from '@/engine/ingest/pipeline';
import { type DatasetBundle, loadDatasetBundle, querySidecarPage, type SidecarFailureRow } from '@/engine/ingest/query';
import { DEFAULT_PROJECT_ID } from '@/engine/storage/db';
import { getOpfsRoot } from '@/engine/storage/opfs';
import { QualityReportTab } from '@/features/quality/QualityReportTab';
import { formatBytes, useWorkspace } from '@/features/storage/workspace';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/ui/tabs';
import { createIngestWorkerSession } from '@/workers/ingest-client';
import { DeleteDatasetDialog } from './DeleteDatasetDialog';
import { VirtualizedDataGrid } from './VirtualizedDataGrid';

export type DatasetDetailTab = 'data' | 'columns' | 'quality' | 'settings' | 'versions' | 'activity';

export function DatasetDetailView({
  datasetId,
  initialTab = 'data',
}: {
  readonly datasetId: string;
  readonly initialTab?: DatasetDetailTab;
}) {
  const navigate = useNavigate();
  const engineState = useEngineState();
  const { db, datasetsCount, lockState } = useWorkspace();

  const [bundle, setBundle] = useState<DatasetBundle | null>(null);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<DatasetDetailTab>(initialTab);
  const [showProvenance, setShowProvenance] = useState(true);
  const [highlightRowId, setHighlightRowId] = useState<number | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const [verifying, setVerifying] = useState(false);
  const [verifyResult, setVerifyResult] = useState<VerifyIntegrityResult | null>(null);
  const [replaying, setReplaying] = useState(false);
  const [replayResult, setReplayResult] = useState<ReplayResult | null>(null);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [copiedHash, setCopiedHash] = useState(false);

  const [sidecarRows, setSidecarRows] = useState<readonly SidecarFailureRow[]>([]);
  const [sidecarLoaded, setSidecarLoaded] = useState(false);

  const reload = useCallback(async () => {
    void datasetsCount;
    setLoading(true);
    try {
      const b = await loadDatasetBundle(db, datasetId);
      setBundle(b);
    } finally {
      setLoading(false);
    }
  }, [db, datasetId, datasetsCount]);

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setVerifyResult(null);
    setReplayResult(null);
    setVerifyError(null);
    setHighlightRowId(null);
    setSidecarLoaded(false);
    setSidecarRows([]);
    void reload();
  }, [reload]);

  useEffect(() => {
    const hv = bundle?.headVersion;
    const loaded = getLoadedEngine();
    if (!hv?.sidecarPath || engineState.status !== 'ready' || !loaded || sidecarLoaded) return;
    let active = true;
    querySidecarPage({
      engine: {
        db: loaded.db as unknown as IngestDuckDb,
        conn: loaded.conn as unknown as IngestDuckDbConnection,
      },
      datasetId,
      version: hv,
      offset: 0,
      limit: 200,
    })
      .then((rows) => {
        if (active) {
          setSidecarRows(rows);
          setSidecarLoaded(true);
        }
      })
      .catch(() => {
        if (active) setSidecarLoaded(true);
      });
    return () => {
      active = false;
    };
  }, [bundle, datasetId, engineState, sidecarLoaded]);

  const handleVerifyIntegrity = async () => {
    const loaded = getLoadedEngine();
    if (!bundle || engineState.status !== 'ready' || !loaded) return;
    setVerifying(true);
    setVerifyError(null);
    const worker = createIngestWorkerSession();
    try {
      const root = await getOpfsRoot();
      const res = await verifyVersionIntegrity({
        projectId: DEFAULT_PROJECT_ID,
        metaDb: db,
        root,
        engine: {
          db: loaded.db as unknown as IngestDuckDb,
          conn: loaded.conn as unknown as IngestDuckDbConnection,
          duckdbVersion: loaded.duckdbVersion,
        },
        worker,
        versionId: bundle.headVersion.id,
      });
      setVerifyResult(res);
      await reload();
    } catch (err) {
      setVerifyError(err instanceof Error ? err.message : String(err));
    } finally {
      worker.dispose();
      setVerifying(false);
    }
  };

  const handleReplay = async () => {
    const loaded = getLoadedEngine();
    if (!bundle || engineState.status !== 'ready' || !loaded) return;
    setReplaying(true);
    setVerifyError(null);
    const worker = createIngestWorkerSession();
    try {
      const root = await getOpfsRoot();
      const res = await replayImportSpec({
        metaDb: db,
        root,
        engine: {
          db: loaded.db as unknown as IngestDuckDb,
          conn: loaded.conn as unknown as IngestDuckDbConnection,
          duckdbVersion: loaded.duckdbVersion,
        },
        worker,
        expectedVersionId: bundle.headVersion.id,
      });
      setReplayResult(res);
      await reload();
    } catch (err) {
      setVerifyError(err instanceof Error ? err.message : String(err));
    } finally {
      worker.dispose();
      setReplaying(false);
    }
  };

  if (loading && !bundle) {
    return <div className="p-6 text-sm text-muted-foreground">Loading dataset...</div>;
  }

  if (!bundle) {
    return (
      <div className="max-w-xl space-y-4 rounded-xl border border-dashed p-6">
        <h1 className="font-semibold text-lg">Dataset not found</h1>
        <p className="text-sm text-muted-foreground">This dataset may have been deleted from local browser storage.</p>
        <Button asChild size="sm" variant="outline">
          <Link to="/library">Return to Data Library</Link>
        </Button>
      </div>
    );
  }

  const { dataset, headVersion, versions, importSpec, source, audits, relatedDatasets } = bundle;
  const isExcelSource =
    source?.detectedFormat === 'xlsx' || source?.detectedFormat === 'xlsm' || source?.detectedFormat === 'xls';
  const totalFailures = headVersion.rejectCount + headVersion.castFailureCount;

  return (
    <div className="max-w-6xl space-y-6" data-testid="dataset-detail-view">
      {/* Header */}
      <header className="flex flex-col gap-4 border-b pb-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <Button asChild variant="ghost" size="icon-sm" aria-label="Back to Data Library">
              <Link to="/library">
                <ArrowLeft aria-hidden />
              </Link>
            </Button>
            <h1 className="truncate font-semibold text-2xl">{dataset.name}</h1>
            {source && <Badge variant="outline">{source.detectedFormat.toUpperCase()}</Badge>}
            <Badge variant={headVersion.tier === 'large' ? 'warning' : 'info'}>
              {headVersion.tier === 'large' ? 'Large tier' : 'Comfortable'}
            </Badge>
            {dataset.isSample && (
              <Badge variant="info" data-testid="detail-sample-badge">
                {dataset.sampleLabel ?? 'Sample data (synthetic)'}
              </Badge>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pl-9 text-xs text-muted-foreground">
            <span className="tabular-nums">
              {headVersion.rowCount.toLocaleString('en-US')} rows × {headVersion.columnCount} columns
            </span>
            <span className="tabular-nums">Parquet: {formatBytes(headVersion.opfsByteSize)}</span>
            {headVersion.sidecarByteSize !== undefined && (
              <span className="tabular-nums">Failures log: {formatBytes(headVersion.sidecarByteSize)}</span>
            )}
            <span className="font-mono">v{headVersion.seq}</span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="outline"
            disabled={verifying || engineState.status !== 'ready'}
            onClick={() => void handleVerifyIntegrity()}
            data-testid="verify-integrity-button"
          >
            <ShieldCheck aria-hidden />
            {verifying ? 'Verifying...' : 'Verify integrity'}
          </Button>
          {isExcelSource && source && (
            <Button asChild size="sm" variant="outline" disabled={lockState === 'held-elsewhere'}>
              <Link to="/library/import" search={{ sourceId: source.id }}>
                <FileSpreadsheet aria-hidden />
                Import another sheet
              </Link>
            </Button>
          )}
          <Button
            size="sm"
            variant="destructive"
            disabled={lockState === 'held-elsewhere'}
            onClick={() => setDeleteOpen(true)}
            data-testid="detail-delete-button"
          >
            <Trash2 aria-hidden />
            Delete
          </Button>
        </div>
      </header>

      {/* Integrity verification banner when user verified */}
      {verifyResult && (
        <div
          role="status"
          data-testid="integrity-result-banner"
          className={`flex items-start gap-2.5 rounded-xl border p-3.5 text-sm ${
            verifyResult.verified ? 'border-success/40 bg-success/10' : 'border-destructive/40 bg-destructive/10'
          }`}
        >
          {verifyResult.verified ? (
            <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
          ) : (
            <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
          )}
          <div className="space-y-0.5">
            <p className="font-medium">
              {verifyResult.verified
                ? 'Integrity verification passed: stored Parquet rows and source file hash match.'
                : 'Integrity mismatch detected between stored files and committed metadata.'}
            </p>
            <p className="font-mono text-xs text-muted-foreground">
              Computed: {verifyResult.actualChecksum} (Source intact:{' '}
              {verifyResult.sourceIntact === null ? 'n/a' : String(verifyResult.sourceIntact)})
            </p>
          </div>
        </div>
      )}

      {verifyError && (
        <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-3 text-sm">
          {verifyError}
        </div>
      )}

      {/* Warnings */}
      {headVersion.warnings.length > 0 && (
        <div className="space-y-1.5">
          {headVersion.warnings.map((w) => (
            <div
              key={`${w.code}-${w.column ?? ''}-${w.sheet ?? ''}-${w.message}`}
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-sm ${
                w.severity === 'warning' ? 'border-warning/40 bg-warning/10' : 'border-info/35 bg-info/10'
              }`}
            >
              {w.severity === 'warning' ? (
                <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
              ) : (
                <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
              )}
              <span>{w.message}</span>
            </div>
          ))}
        </div>
      )}

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as DatasetDetailTab)}>
        <TabsList aria-label="Dataset views">
          <TabsTrigger value="data">Data</TabsTrigger>
          <TabsTrigger value="columns">Columns ({headVersion.columnCount})</TabsTrigger>
          <TabsTrigger value="quality" data-testid="tab-quality">
            Quality
          </TabsTrigger>
          <TabsTrigger value="settings">Import settings</TabsTrigger>
          <TabsTrigger value="versions">
            Versions & Integrity{totalFailures > 0 ? ` (${totalFailures} failures)` : ''}
          </TabsTrigger>
          <TabsTrigger value="activity">Activity ({audits.length})</TabsTrigger>
        </TabsList>

        <TabsContent value="data" className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              <input type="checkbox" checked={showProvenance} onChange={(e) => setShowProvenance(e.target.checked)} />
              <span>Show internal provenance columns (_dm_row_id, _dm_src_ref)</span>
            </label>
            {highlightRowId !== null && (
              <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <Badge variant="info">Inspecting row #{highlightRowId}</Badge>
                <Button type="button" size="xs" variant="ghost" onClick={() => setHighlightRowId(null)}>
                  Clear highlight
                </Button>
              </div>
            )}
          </div>
          <VirtualizedDataGrid
            datasetId={dataset.id}
            version={headVersion}
            engineState={engineState}
            showProvenance={showProvenance}
            paused={deleteOpen}
            highlightRowId={highlightRowId}
          />
        </TabsContent>

        <TabsContent value="quality">
          <QualityReportTab
            db={db}
            dataset={dataset}
            version={headVersion}
            {...(source ? { source } : {})}
            engineState={engineState}
            lockState={lockState}
            onInspectRow={(rowId) => {
              setShowProvenance(true);
              setHighlightRowId(rowId);
              setActiveTab('data');
            }}
            onProfileSaved={() => {
              void reload();
            }}
          />
        </TabsContent>

        <TabsContent value="columns">
          <div className="overflow-x-auto rounded-xl border bg-background">
            <table className="w-full text-left text-sm" data-testid="dataset-columns-table">
              <thead className="border-b bg-muted/60 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Column name</th>
                  <th className="px-3 py-2 font-medium">Original header</th>
                  <th className="px-3 py-2 font-medium">Logical type</th>
                  <th className="px-3 py-2 font-medium">DuckDB SQL type</th>
                  <th className="px-3 py-2 font-medium">Semantic role</th>
                  <th className="px-3 py-2 font-medium">Default agg</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {headVersion.schema.map((col) => (
                  <tr key={col.name}>
                    <td className="px-3 py-2 font-mono font-medium text-xs">{col.name}</td>
                    <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{col.originalHeader}</td>
                    <td className="px-3 py-2">
                      <Badge variant="outline">{col.type}</Badge>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{col.sqlType ?? col.type}</td>
                    <td className="px-3 py-2">
                      <Badge variant="secondary">{col.role}</Badge>
                    </td>
                    <td className="px-3 py-2 font-mono text-xs text-muted-foreground">{col.defaultAggregation}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </TabsContent>

        <TabsContent value="settings" className="space-y-4">
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <div className="space-y-2 rounded-xl border bg-card p-4 text-sm">
              <h2 className="font-semibold">Source file provenance</h2>
              {source ? (
                <dl className="space-y-1.5">
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">File name</dt>
                    <dd className="font-mono text-xs">{source.fileName}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Detected format</dt>
                    <dd>{source.detectedFormat.toUpperCase()}</dd>
                  </div>
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Original size</dt>
                    <dd className="tabular-nums">{formatBytes(source.byteSize)}</dd>
                  </div>
                  <div>
                    <dt className="text-muted-foreground">Source SHA-256</dt>
                    <dd className="mt-0.5 break-all font-mono text-xs">{source.sha256}</dd>
                  </div>
                </dl>
              ) : (
                <p className="text-muted-foreground">No linked source record.</p>
              )}
            </div>

            <div className="space-y-2 rounded-xl border bg-card p-4 text-sm">
              <h2 className="font-semibold">Recorded ImportSpec (v1)</h2>
              {importSpec ? (
                <dl className="space-y-1.5">
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Format</dt>
                    <dd>{importSpec.spec.format.toUpperCase()}</dd>
                  </div>
                  {importSpec.spec.sheet && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Worksheet / Region</dt>
                      <dd className="font-mono text-xs">
                        {importSpec.spec.sheet}
                        {importSpec.spec.region ? ` (${importSpec.spec.region.ref})` : ''}
                      </dd>
                    </div>
                  )}
                  {importSpec.spec.dialect && (
                    <div className="flex justify-between gap-4">
                      <dt className="text-muted-foreground">Encoding / Delimiter</dt>
                      <dd className="font-mono text-xs">
                        {importSpec.spec.encoding ?? 'utf-8'} · {JSON.stringify(importSpec.spec.dialect.delimiter)}
                      </dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Null tokens</dt>
                    <dd className="font-mono text-xs">
                      {importSpec.spec.applyNullTokens
                        ? importSpec.spec.nullTokens.map((t) => JSON.stringify(t)).join(', ')
                        : 'Disabled'}
                    </dd>
                  </div>
                </dl>
              ) : (
                <p className="text-muted-foreground">Import specification unavailable.</p>
              )}
            </div>
          </div>

          {relatedDatasets.length > 0 && (
            <div className="space-y-2 rounded-xl border bg-card p-4 text-sm">
              <h2 className="font-semibold">Other datasets sharing this source workbook</h2>
              <ul className="flex flex-wrap gap-2">
                {relatedDatasets.map((rel) => (
                  <li key={rel.id}>
                    <Button asChild size="sm" variant="outline">
                      <Link to="/library/$datasetId" params={{ datasetId: rel.id }}>
                        {rel.name}
                      </Link>
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </TabsContent>

        <TabsContent value="versions" className="space-y-6">
          <div className="space-y-3 rounded-xl border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="font-semibold text-base">Version history & verification</h2>
              <div className="flex flex-wrap gap-2">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={verifying || engineState.status !== 'ready'}
                  onClick={() => void handleVerifyIntegrity()}
                >
                  <ShieldCheck aria-hidden />
                  Verify stored Parquet
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={replaying || engineState.status !== 'ready' || !source}
                  onClick={() => void handleReplay()}
                  data-testid="replay-spec-button"
                >
                  <RefreshCw aria-hidden />
                  {replaying ? 'Replaying...' : 'Replay from original file'}
                </Button>
              </div>
            </div>

            {replayResult && (
              <div
                role="status"
                data-testid="replay-result-banner"
                className={`rounded-lg border p-3 text-sm ${
                  replayResult.matched ? 'border-success/40 bg-success/10' : 'border-destructive/40 bg-destructive/10'
                }`}
              >
                <p className="font-medium">
                  {replayResult.matched
                    ? 'Deterministic replay passed: re-running ImportSpec produced an identical dm-rowsha256-v1 checksum.'
                    : 'Replay produced a different result from committed version.'}
                </p>
                <p className="mt-0.5 font-mono text-xs text-muted-foreground">
                  Expected {replayResult.expectedChecksum} · Replay {replayResult.replayChecksum}
                </p>
              </div>
            )}

            <div className="overflow-x-auto rounded-lg border bg-background">
              <table className="w-full text-left text-xs">
                <thead className="border-b bg-muted/60 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Version</th>
                    <th className="px-3 py-2 font-medium">Rows × Cols</th>
                    <th className="px-3 py-2 font-medium">Failures</th>
                    <th className="px-3 py-2 font-medium">Checksum (dm-rowsha256-v1)</th>
                    <th className="px-3 py-2 font-medium">Engine</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {versions.map((v) => (
                    <tr key={v.id}>
                      <td className="px-3 py-2 font-mono font-medium">
                        v{v.seq}
                        {v.id === headVersion.id ? ' (head)' : ''}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {v.rowCount.toLocaleString('en-US')} × {v.columnCount}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {v.rejectCount + v.castFailureCount} ({v.rejectCount} row, {v.castFailureCount} cell)
                      </td>
                      <td className="px-3 py-2 font-mono">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate max-w-[220px]">{v.rowChecksum.sha256}</span>
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label="Copy SHA-256 checksum"
                            onClick={() => {
                              void navigator.clipboard?.writeText(v.rowChecksum.sha256);
                              setCopiedHash(true);
                              setTimeout(() => setCopiedHash(false), 1500);
                            }}
                          >
                            <Copy aria-hidden />
                          </Button>
                          {copiedHash && <span className="text-[11px] text-success">Copied</span>}
                        </div>
                      </td>
                      <td className="px-3 py-2 font-mono text-muted-foreground">DuckDB {v.engine.duckdb}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <section className="space-y-2" aria-label="Failure sidecar details">
            <h2 className="font-semibold text-base">Cast failure & rejected row log ({totalFailures})</h2>
            {totalFailures === 0 ? (
              <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                Every row and cell parsed without type-cast failures or rejected CSV lines.
              </p>
            ) : (
              <div className="overflow-x-auto rounded-xl border bg-background">
                <table className="w-full text-left text-xs" data-testid="sidecar-failures-table">
                  <thead className="border-b bg-muted/60 text-muted-foreground">
                    <tr>
                      <th className="px-3 py-2 font-medium">Source ref</th>
                      <th className="px-3 py-2 font-medium">Column</th>
                      <th className="px-3 py-2 font-medium">Original text</th>
                      <th className="px-3 py-2 font-medium">Target type</th>
                      <th className="px-3 py-2 font-medium">Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y font-mono">
                    {sidecarRows.map((row) => (
                      <tr key={`${row._dm_src_ref}-${row.column_name}-${row.raw_value ?? 'null'}-${row.target_type}`}>
                        <td className="px-3 py-2 tabular-nums">{row._dm_src_ref}</td>
                        <td className="px-3 py-2 font-medium">{row.column_name}</td>
                        <td className="px-3 py-2 text-destructive">{row.raw_value ?? 'NULL'}</td>
                        <td className="px-3 py-2 text-muted-foreground">{row.target_type}</td>
                        <td className="px-3 py-2 font-sans">{row.failure_reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </TabsContent>

        <TabsContent value="activity">
          <div className="overflow-x-auto rounded-xl border bg-background">
            <table className="w-full text-left text-sm" data-testid="dataset-activity-table">
              <thead className="border-b bg-muted/60 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Timestamp</th>
                  <th className="px-3 py-2 font-medium">Action</th>
                  <th className="px-3 py-2 font-medium">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {audits.map((a) => (
                  <tr key={a.id}>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-muted-foreground tabular-nums">
                      {new Date(a.at).toLocaleString()}
                    </td>
                    <td className="px-3 py-2">
                      <Badge variant="outline">{a.action}</Badge>
                    </td>
                    <td className="px-3 py-2">{a.details}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </TabsContent>
      </Tabs>

      <DeleteDatasetDialog
        dataset={dataset}
        {...(source ? { source } : {})}
        siblingDatasets={relatedDatasets}
        parquetByteSize={headVersion.opfsByteSize}
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        onDeleted={() => {
          void navigate({ to: '/library' });
        }}
      />
    </div>
  );
}
