// Overview v1 (M1_PLAN §4.1 step 5): welcome & import CTA, dataset count and recent datasets,
// real audit activity log, synthetic sample loader, engine/storage readiness, and section index.
import { Link } from '@tanstack/react-router';
import { Activity, Database, FileSpreadsheet, FileText, FolderOpen, Plus } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useState } from 'react';
import { useEngineState } from '@/app/engine';
import { PageHeader, Panel } from '@/app/page';
import { SECTIONS } from '@/app/sections';
import { STAGE_LABEL } from '@/engine/duckdb/stages';
import { loadLatestProfilesByDataset } from '@/engine/storage/commit';
import type { AuditRecord, DatasetRecord, SourceRecord, StoredProfileRecord, VersionRecord } from '@/engine/storage/db';
import { IngestErrorCard } from '@/features/import/IngestErrorCard';
import { SAMPLE_DATASETS, type SampleDatasetEntry, type SampleDatasetId } from '@/features/samples/sample-catalog';
import { loadSyntheticSampleDataset } from '@/features/samples/sample-loader';
import { formatBytes, useWorkspace } from '@/features/storage/workspace';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-0.5 py-1.5 sm:grid-cols-[164px_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

interface OverviewSnapshot {
  readonly recent: ReadonlyArray<{
    readonly dataset: DatasetRecord;
    readonly version?: VersionRecord;
    readonly source?: SourceRecord;
    readonly latestProfile?: StoredProfileRecord;
  }>;
  readonly datasetById: ReadonlyMap<string, DatasetRecord>;
  readonly loadedSampleFileNames: ReadonlyMap<string, readonly DatasetRecord[]>;
  readonly auditRows: readonly AuditRecord[];
}

function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function OverviewView() {
  const engine = useEngineState();
  const { db, lockState, lockController, datasetsCount, persistedState, opfsAvailable, refreshWorkspace } =
    useWorkspace();
  const sections = SECTIONS.filter((s) => s.path !== '/');

  const [snapshot, setSnapshot] = useState<OverviewSnapshot>({
    recent: [],
    datasetById: new Map(),
    loadedSampleFileNames: new Map(),
    auditRows: [],
  });
  const [loadingSampleId, setLoadingSampleId] = useState<SampleDatasetId | null>(null);
  const [sampleError, setSampleError] = useState<Error | null>(null);
  const [sampleNotice, setSampleNotice] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);

  const hasOpfs =
    opfsAvailable ||
    (typeof navigator !== 'undefined' &&
      'storage' in navigator &&
      typeof navigator.storage.getDirectory === 'function');
  const hasIndexedDb = typeof globalThis !== 'undefined' && 'indexedDB' in globalThis;
  const hasWebGpuApi = typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean(navigator.gpu);

  const loadSnapshot = useCallback(async () => {
    void datasetsCount;
    void refreshSeq;
    const [allDatasets, versions, sources, auditRows, latestProfiles] = await Promise.all([
      db.datasets.orderBy('updatedAt').reverse().toArray(),
      db.versions.toArray(),
      db.sources.toArray(),
      db.audit.orderBy('at').reverse().limit(8).toArray(),
      loadLatestProfilesByDataset(db),
    ]);

    const versionById = new Map(versions.map((v) => [v.id, v]));
    const sourceById = new Map(sources.map((s) => [s.id, s]));
    const datasetById = new Map(allDatasets.map((d) => [d.id, d]));

    const loadedSampleFileNames = new Map<string, DatasetRecord[]>();
    for (const ds of allDatasets) {
      if (!ds.isSample) continue;
      const srcId = ds.lineage[0];
      const src = srcId ? sourceById.get(srcId) : undefined;
      if (!src) continue;
      const existing = loadedSampleFileNames.get(src.fileName) ?? [];
      existing.push(ds);
      loadedSampleFileNames.set(src.fileName, existing);
    }

    const recent = allDatasets.slice(0, 5).map((ds) => {
      const version = versionById.get(ds.headVersionId);
      const srcId = ds.lineage[0];
      const source = srcId ? sourceById.get(srcId) : undefined;
      const prof = latestProfiles.get(ds.id);
      const latestProfile = prof && version && prof.versionId === version.id ? prof : undefined;
      return {
        dataset: ds,
        ...(version ? { version } : {}),
        ...(source ? { source } : {}),
        ...(latestProfile ? { latestProfile } : {}),
      };
    });

    setSnapshot({
      recent,
      datasetById,
      loadedSampleFileNames,
      auditRows,
    });
  }, [db, datasetsCount, refreshSeq]);

  useEffect(() => {
    void loadSnapshot();
  }, [loadSnapshot]);

  const handleLoadSample = async (sample: SampleDatasetEntry) => {
    setSampleError(null);
    setSampleNotice(null);
    setLoadingSampleId(sample.id);
    try {
      const created = await loadSyntheticSampleDataset({
        sample,
        db,
        lockController,
      });
      await refreshWorkspace();
      setRefreshSeq((n) => n + 1);
      setSampleNotice(
        `Loaded ${created.map((r) => `"${r.dataset.name}"`).join(' and ')} (${created.reduce((s, r) => s + r.version.rowCount, 0).toLocaleString('en-US')} total rows).`,
      );
    } catch (err) {
      setSampleError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setLoadingSampleId(null);
    }
  };

  return (
    <div className="max-w-5xl space-y-6">
      <PageHeader
        title="Overview"
        context="Import CSV and Excel files into local browser storage, inspect data quality, and verify integrity."
        actions={
          <Button asChild size="sm" disabled={lockState === 'held-elsewhere'}>
            <Link to="/library/import" data-testid="overview-import-cta">
              <Plus aria-hidden />
              Import CSV or Excel file
            </Link>
          </Button>
        }
      />

      {/* Welcome area & workflow entry */}
      <section aria-label="Workspace welcome" className="rounded-xl border bg-card p-5">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div className="max-w-2xl space-y-1">
            <h2 className="font-semibold text-base text-card-foreground">Local-first workspace on this device</h2>
            <p className="text-muted-foreground text-sm">
              Every file stays in your browser&apos;s OPFS Parquet store and IndexedDB metadata with SHA-256 provenance.
              Zero bytes are sent to remote servers.
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Button asChild size="sm" disabled={lockState === 'held-elsewhere'}>
              <Link to="/library/import">
                <Plus aria-hidden />
                Import file
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to="/library">
                <FolderOpen aria-hidden />
                Data Library
              </Link>
            </Button>
          </div>
        </div>
      </section>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Dataset count and recent datasets */}
        <Panel title="Recent datasets">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              <span className="font-semibold text-foreground tabular-nums" data-testid="overview-dataset-count">
                {datasetsCount}
              </span>{' '}
              stored dataset{datasetsCount === 1 ? '' : 's'}
            </span>
            <Link
              to="/library"
              className="font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2"
            >
              Open Data Library
            </Link>
          </div>

          {snapshot.recent.length === 0 ? (
            <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">
              No datasets imported yet. Import a CSV or Excel file above, or load a synthetic sample below.
            </p>
          ) : (
            <ul className="space-y-2" data-testid="overview-recent-datasets">
              {snapshot.recent.map(({ dataset, version, source, latestProfile }) => {
                const isExcel =
                  source?.detectedFormat === 'xlsx' ||
                  source?.detectedFormat === 'xlsm' ||
                  source?.detectedFormat === 'xls';
                return (
                  <li
                    key={dataset.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {isExcel ? (
                          <FileSpreadsheet aria-hidden className="size-3.5 shrink-0 text-primary" />
                        ) : (
                          <FileText aria-hidden className="size-3.5 shrink-0 text-primary" />
                        )}
                        <Link
                          to="/library/$datasetId"
                          params={{ datasetId: dataset.id }}
                          className="truncate font-medium text-foreground hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                        >
                          {dataset.name}
                        </Link>
                        {dataset.isSample && (
                          <Badge variant="info" className="text-[11px]">
                            {dataset.sampleLabel ?? 'Sample data (synthetic)'}
                          </Badge>
                        )}
                        {latestProfile && (
                          <Link
                            to="/library/$datasetId"
                            params={{ datasetId: dataset.id }}
                            search={{ tab: 'quality' }}
                            className="focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                          >
                            <Badge
                              variant={
                                latestProfile.report.summary.issueCountsBySeverity.high > 0
                                  ? 'destructive'
                                  : latestProfile.report.summary.totalIssues > 0
                                    ? 'warning'
                                    : 'success'
                              }
                              className="text-[11px]"
                            >
                              {latestProfile.report.summary.totalIssues} finding
                              {latestProfile.report.summary.totalIssues === 1 ? '' : 's'}
                            </Badge>
                          </Link>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground tabular-nums">
                        {version && (
                          <span>
                            {version.rowCount.toLocaleString('en-US')} rows × {version.columnCount} cols
                          </span>
                        )}
                        {version && <span>· {formatBytes(version.opfsByteSize)}</span>}
                        {source && <span>· {source.detectedFormat.toUpperCase()}</span>}
                      </div>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatTimestamp(dataset.updatedAt)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        {/* Recent activity from the real audit log */}
        <Panel title="Recent activity">
          {snapshot.auditRows.length === 0 ? (
            <p
              className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground"
              data-testid="overview-audit-empty"
            >
              No activity recorded yet. Import, integrity check, replay, and deletion events appear here.
            </p>
          ) : (
            <ul className="space-y-2" data-testid="overview-audit-list">
              {snapshot.auditRows.map((row) => {
                const ds = snapshot.datasetById.get(row.datasetId);
                return (
                  <li
                    key={row.id}
                    className="flex items-start justify-between gap-3 rounded-lg border px-3 py-2 text-sm"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Activity aria-hidden className="size-3.5 shrink-0 text-primary" />
                        <Badge variant="outline" className="uppercase text-[10px]">
                          {row.action}
                        </Badge>
                        {ds ? (
                          <Link
                            to="/library/$datasetId"
                            params={{ datasetId: ds.id }}
                            className="truncate font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                          >
                            {ds.name}
                          </Link>
                        ) : (
                          <span className="text-xs text-muted-foreground">Dataset {row.datasetId}</span>
                        )}
                      </div>
                      <p className="truncate text-xs text-muted-foreground">{row.details}</p>
                    </div>
                    <span className="shrink-0 text-xs text-muted-foreground">{formatTimestamp(row.at)}</span>
                  </li>
                );
              })}
            </ul>
          )}
        </Panel>

        {/* Synthetic sample datasets */}
        <Panel title="Try synthetic samples" className="lg:col-span-2">
          <div className="space-y-4">
            <p className="text-sm text-muted-foreground">
              Explore DataMind immediately using built-in synthetic datasets. Each sample imports through the standard
              local pipeline and carries a visible &ldquo;Sample data (synthetic)&rdquo; label.
            </p>

            {sampleError && <IngestErrorCard error={sampleError} />}
            {sampleNotice && (
              <div
                className="rounded-lg border border-primary/40 bg-primary/10 px-3 py-2 text-sm"
                data-testid="sample-load-notice"
              >
                {sampleNotice}
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-3" data-testid="overview-samples-grid">
              {SAMPLE_DATASETS.map((sample) => {
                const loaded = snapshot.loadedSampleFileNames.get(sample.fileName) ?? [];
                const isBusy = loadingSampleId === sample.id;
                const firstLoaded = loaded[0];

                return (
                  <article
                    key={sample.id}
                    data-testid={`sample-card-${sample.id}`}
                    className="flex flex-col justify-between gap-3 rounded-xl border bg-background p-4"
                  >
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="info">Sample data (synthetic)</Badge>
                        <Badge variant="outline">{sample.formatLabel}</Badge>
                      </div>
                      <h3 className="font-semibold text-sm">{sample.title}</h3>
                      <p className="text-xs text-muted-foreground">{sample.description}</p>
                      <p className="text-xs text-muted-foreground tabular-nums">{sample.summaryStats}</p>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                      <Button
                        size="sm"
                        variant={loaded.length > 0 ? 'outline' : 'default'}
                        disabled={
                          engine.status !== 'ready' || loadingSampleId !== null || lockState === 'held-elsewhere'
                        }
                        onClick={() => void handleLoadSample(sample)}
                        data-testid={`load-sample-${sample.id}`}
                      >
                        <Database aria-hidden />
                        {isBusy ? 'Importing...' : loaded.length > 0 ? 'Import fresh copy' : 'Load sample'}
                      </Button>

                      {firstLoaded && (
                        <Link
                          to="/library/$datasetId"
                          params={{ datasetId: firstLoaded.id }}
                          className="text-xs font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2"
                          data-testid={`open-sample-${sample.id}`}
                        >
                          {loaded.length > 1 ? `Open (${loaded.length} sheets)` : 'Open dataset'}
                        </Link>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </Panel>

        <Panel title="Analysis engine in this browser">
          <dl>
            <Row label="Status">
              {engine.status === 'loading' && `Loading${engine.stage ? ` · ${STAGE_LABEL[engine.stage]}` : ''}`}
              {engine.status === 'ready' && 'Ready'}
              {engine.status === 'failed' && `Failed · ${engine.message}`}
            </Row>
            {engine.status === 'ready' && (
              <>
                <Row label="Engine">DuckDB {engine.duckdbVersion} (WebAssembly)</Row>
                <Row label="Engine file">
                  {engine.engineSource === 'service-worker' ? (
                    <>
                      Downloaded from jsDelivr and checked against its pinned{' '}
                      <span className="whitespace-nowrap">SHA-256</span> hash, then kept in this browser
                    </>
                  ) : (
                    `Downloaded from jsDelivr without an integrity check, because ${engine.fallbackReason}`
                  )}
                </Row>
                <Row label="Parquet support">
                  {engine.loadedExtensions.includes('parquet') ? 'Loaded' : 'Not loaded'}
                </Row>
                <Row label="Load time">
                  <span className="tabular-nums">{(engine.totalMs / 1000).toFixed(1)} s</span>
                </Row>
              </>
            )}
          </dl>
        </Panel>

        <Panel title="Device and storage readiness">
          <dl>
            <Row label="Data handling">Processed in this browser on this device; files are not uploaded</Row>
            <Row label="File storage (OPFS)">{hasOpfs ? 'Supported' : 'Unavailable'}</Row>
            <Row label="Metadata (IndexedDB)">{hasIndexedDb ? 'Supported' : 'Unavailable'}</Row>
            <Row label="Persistent storage">
              {persistedState === 'checking' && 'Checking'}
              {persistedState === 'granted' && 'Granted'}
              {persistedState === 'best-effort' && 'Best-effort (not granted by browser)'}
              {persistedState === 'unavailable' && 'Unavailable'}
            </Row>
            <Row label="WebGPU API">{hasWebGpuApi ? 'Available for optional on-device AI' : 'Unavailable'}</Row>
          </dl>
        </Panel>

        <Panel title="Sections in v0.1" className="lg:col-span-2">
          <ul className="grid grid-cols-1 gap-x-6 gap-y-3 sm:grid-cols-2">
            {sections.map((section) => {
              const Icon = section.icon;
              return (
                <li key={section.path} className="flex items-start gap-2.5">
                  <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
                  <div className="min-w-0">
                    <Link
                      to={section.path}
                      className="font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-ring focus-visible:outline-offset-2"
                    >
                      {section.label}
                    </Link>
                    <p className="text-muted-foreground text-xs">{section.purpose}</p>
                  </div>
                </li>
              );
            })}
          </ul>
        </Panel>
      </div>
    </div>
  );
}
