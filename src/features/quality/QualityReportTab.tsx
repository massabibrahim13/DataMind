// Dataset Quality Profiling report UI (FR-DQ-001..006, UI_UX_SPEC §5.2, §6, §8, §10).
// Restraint-first, factual counts only (no arbitrary quality score), lightweight SVG/CSS visuals (no ECharts),
// and zero mutations to source files or dataset versions.
import {
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileSearch,
  Info,
  KeyRound,
  Play,
  RefreshCw,
  ShieldAlert,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type EngineState, getLoadedEngine } from '@/app/engine';
import type { EvidenceRecord } from '@/engine/evidence/schema';
import type { IngestDuckDb, IngestDuckDbConnection } from '@/engine/ingest/duckdb-types';
import {
  exportProfileReportCsv,
  exportProfileReportHtml,
  exportProfileReportJson,
  exportProfileReportMarkdown,
} from '@/engine/profile/export';
import { ProfileCancelledError, type ProfileProgressEvent, runAndSaveDatasetProfile } from '@/engine/profile/profiler';
import {
  type ColumnProfile,
  formatLocalIsoDate,
  LARGE_PROFILE_ROW_THRESHOLD,
  type ProfileMode,
  type ProfileReport,
  type QualityIssue,
  type QualityIssueSeverity,
} from '@/engine/profile/specs';
import { listProfilesForVersion } from '@/engine/storage/commit';
import type { DataMindDB, DatasetRecord, SourceRecord, StoredProfileRecord, VersionRecord } from '@/engine/storage/db';
import type { WriterLockState } from '@/engine/storage/lock';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/ui/dropdown-menu';
import { Input } from '@/ui/input';
import { Progress } from '@/ui/progress';
import { CompletenessBar, MiniHistogramSvg, TopValuesBars } from './MiniDistributions';

interface QualityReportTabProps {
  readonly db: DataMindDB;
  readonly dataset: DatasetRecord;
  readonly version: VersionRecord;
  readonly source?: SourceRecord;
  readonly engineState: EngineState;
  readonly lockState: WriterLockState;
  readonly onInspectRow: (rowId: number) => void;
  readonly onProfileSaved?: () => void;
}

function severityBadgeVariant(sev: QualityIssueSeverity): 'destructive' | 'warning' | 'secondary' | 'info' {
  if (sev === 'high') return 'destructive';
  if (sev === 'medium') return 'warning';
  if (sev === 'info') return 'info';
  return 'secondary';
}

function SeverityIcon({ severity }: { readonly severity: QualityIssueSeverity }) {
  if (severity === 'high') return <ShieldAlert aria-hidden className="size-3.5 shrink-0 text-destructive" />;
  if (severity === 'medium') return <AlertTriangle aria-hidden className="size-3.5 shrink-0 text-warning" />;
  if (severity === 'info') return <Info aria-hidden className="size-3.5 shrink-0 text-info" />;
  return <AlertCircle aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />;
}

function classificationLabel(c: QualityIssue['classification']): string {
  if (c === 'quality_issue') return 'Quality issue';
  if (c === 'anomaly_indicator') return 'Anomaly indicator';
  return 'Advisory hint';
}

function fmtStatNum(v: number | null | undefined, digits = 3): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  if (Number.isInteger(v)) return v.toLocaleString('en-US');
  return v.toLocaleString('en-US', { maximumFractionDigits: digits });
}

function triggerDownload(content: string, fileName: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function safeFileStem(name: string, versionSeq: number): string {
  const clean = name.replace(/[^a-z0-9_-]+/gi, '_').replace(/^_+|_+$/g, '') || 'dataset';
  return `${clean}_v${versionSeq}_quality_report`;
}

export function QualityReportTab({
  db,
  dataset,
  version,
  source,
  engineState,
  lockState,
  onInspectRow,
  onProfileSaved,
}: QualityReportTabProps) {
  const [history, setHistory] = useState<readonly StoredProfileRecord[]>([]);
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [evidence, setEvidence] = useState<EvidenceRecord | null>(null);
  const [loadingStored, setLoadingStored] = useState(true);

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<ProfileProgressEvent | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [cancelledNotice, setCancelledNotice] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const autoTriggeredKeyRef = useRef<string | null>(null);

  // Configuration controls
  const [configOpen, setConfigOpen] = useState(false);
  const [asOfDate, setAsOfDate] = useState<string>(() => formatLocalIsoDate());
  const [pendingKeyCols, setPendingKeyCols] = useState<string[]>([]);
  const [customKeyChecks, setCustomKeyChecks] = useState<string[][]>([]);

  // Findings & inspector state
  const [severityFilter, setSeverityFilter] = useState<'all' | QualityIssueSeverity>('all');
  const [issueQuery, setIssueQuery] = useState('');
  const [expandedIssueIds, setExpandedIssueIds] = useState<ReadonlySet<string>>(() => new Set());
  const [selectedColumnName, setSelectedColumnName] = useState<string | null>(null);
  const [showEvidence, setShowEvidence] = useState(false);
  const [copiedChecksum, setCopiedChecksum] = useState(false);

  const userColumns = useMemo(
    () => version.schema.filter((c) => c.name !== '_dm_row_id' && c.name !== '_dm_src_ref'),
    [version.schema],
  );

  const activeRecord = useMemo(() => {
    if (history.length === 0) return null;
    if (selectedReportId) {
      return history.find((h) => h.id === selectedReportId) ?? history[0] ?? null;
    }
    return history[0] ?? null;
  }, [history, selectedReportId]);

  const activeReport: ProfileReport | null = activeRecord?.report ?? null;

  const loadStoredReports = useCallback(async () => {
    setLoadingStored(true);
    try {
      const rows = await listProfilesForVersion(db, dataset.id, version.id);
      setHistory(rows);
      if (rows.length > 0) {
        const latest = rows[0];
        if (latest) {
          setSelectedReportId((prev) => (prev && rows.some((r) => r.id === prev) ? prev : latest.id));
          setAsOfDate(latest.report.asOfDate);
          setCustomKeyChecks(latest.report.config.keyChecks.map((k) => [...k]));
        }
      }
    } finally {
      setLoadingStored(false);
    }
  }, [db, dataset.id, version.id]);

  useEffect(() => {
    void loadStoredReports();
  }, [loadStoredReports]);

  useEffect(() => {
    if (!activeReport) {
      setEvidence(null);
      return;
    }
    let active = true;
    db.evidence
      .get(activeReport.evidenceId)
      .then((row) => {
        if (active) setEvidence(row?.record ?? null);
      })
      .catch(() => {
        if (active) setEvidence(null);
      });
    return () => {
      active = false;
    };
  }, [db, activeReport]);

  // Cleanup any in-flight profiling run on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const executeProfile = useCallback(
    async (modeOverride?: ProfileMode) => {
      const loaded = getLoadedEngine();
      if (engineState.status !== 'ready' || !loaded || lockState === 'held-elsewhere') return;

      abortRef.current?.abort();
      const ac = new AbortController();
      abortRef.current = ac;

      setRunning(true);
      setRunError(null);
      setCancelledNotice(false);
      setProgress({ stage: 'initializing', label: 'Starting dataset quality profile...', percent: 2 });

      try {
        const res = await runAndSaveDatasetProfile({
          metaDb: db,
          engine: {
            db: loaded.db as unknown as IngestDuckDb,
            conn: loaded.conn as unknown as IngestDuckDbConnection,
            duckdbVersion: loaded.duckdbVersion,
          },
          dataset,
          version,
          ...(source ? { source } : {}),
          config: {
            mode: modeOverride ?? 'auto',
            asOfDate: /^\d{4}-\d{2}-\d{2}$/.test(asOfDate) ? asOfDate : formatLocalIsoDate(),
            keyChecks: customKeyChecks,
          },
          signal: ac.signal,
          onProgress: (ev) => {
            if (!ac.signal.aborted) setProgress(ev);
          },
        });
        const rows = await listProfilesForVersion(db, dataset.id, version.id);
        setHistory(rows);
        setSelectedReportId(res.report.id);
        setEvidence(res.evidence);
        onProfileSaved?.();
      } catch (err) {
        if (err instanceof ProfileCancelledError || ac.signal.aborted) {
          setCancelledNotice(true);
        } else {
          setRunError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (abortRef.current === ac) abortRef.current = null;
        setRunning(false);
        setProgress(null);
      }
    },
    [asOfDate, customKeyChecks, dataset, db, engineState.status, lockState, onProfileSaved, source, version],
  );

  // Automatically profile on first visit to the Quality tab when no report exists yet for this version
  useEffect(() => {
    const triggerKey = `${dataset.id}:${version.id}`;
    if (
      loadingStored ||
      running ||
      history.length > 0 ||
      cancelledNotice ||
      runError !== null ||
      engineState.status !== 'ready' ||
      lockState === 'held-elsewhere' ||
      autoTriggeredKeyRef.current === triggerKey
    ) {
      return;
    }
    autoTriggeredKeyRef.current = triggerKey;
    void executeProfile('auto');
  }, [
    cancelledNotice,
    dataset.id,
    engineState.status,
    executeProfile,
    history.length,
    loadingStored,
    lockState,
    runError,
    running,
    version.id,
  ]);

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const toggleIssue = (id: string) => {
    setExpandedIssueIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleAddKeyCheck = () => {
    if (pendingKeyCols.length === 0) return;
    const keySig = pendingKeyCols.join('\u001f');
    const exists = customKeyChecks.some((k) => k.join('\u001f') === keySig);
    if (!exists) {
      setCustomKeyChecks((prev) => [...prev, [...pendingKeyCols]]);
    }
    setPendingKeyCols([]);
  };

  const handleRemoveKeyCheck = (index: number) => {
    setCustomKeyChecks((prev) => prev.filter((_, idx) => idx !== index));
  };

  const filteredIssues = useMemo(() => {
    if (!activeReport) return [];
    const q = issueQuery.trim().toLowerCase();
    return activeReport.issues.filter((iss) => {
      if (severityFilter !== 'all' && iss.severity !== severityFilter) return false;
      if (!q) return true;
      return (
        iss.title.toLowerCase().includes(q) ||
        iss.description.toLowerCase().includes(q) ||
        iss.columns.some((c) => c.toLowerCase().includes(q)) ||
        iss.kind.toLowerCase().includes(q)
      );
    });
  }, [activeReport, issueQuery, severityFilter]);

  const selectedColumn: ColumnProfile | null = useMemo(() => {
    if (!activeReport || !selectedColumnName) return null;
    return activeReport.columns.find((c) => c.name === selectedColumnName) ?? null;
  }, [activeReport, selectedColumnName]);

  const handleExport = (format: 'json' | 'csv' | 'md' | 'html') => {
    if (!activeReport) return;
    const stem = safeFileStem(activeReport.datasetName, activeReport.versionSeq);
    if (format === 'json') {
      triggerDownload(
        exportProfileReportJson(activeReport, evidence),
        `${stem}.json`,
        'application/json;charset=utf-8',
      );
    } else if (format === 'csv') {
      triggerDownload(exportProfileReportCsv(activeReport), `${stem}.csv`, 'text/csv;charset=utf-8');
    } else if (format === 'md') {
      triggerDownload(exportProfileReportMarkdown(activeReport), `${stem}.md`, 'text/markdown;charset=utf-8');
    } else {
      triggerDownload(exportProfileReportHtml(activeReport), `${stem}.html`, 'text/html;charset=utf-8');
    }
  };

  if (engineState.status === 'loading' && !activeReport) {
    return (
      <div
        className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground"
        data-testid="quality-engine-loading"
      >
        Waiting for the local DuckDB analysis engine to finish loading before profiling this dataset...
      </div>
    );
  }

  if (engineState.status === 'failed' && !activeReport) {
    return (
      <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
        Cannot run quality profiling because the analysis engine failed to load: {engineState.message}
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="quality-report-tab">
      {/* Running progress bar with working Cancel button */}
      {running && (
        <section
          aria-live="polite"
          data-testid="quality-progress-panel"
          className="space-y-3 rounded-xl border bg-card p-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="space-y-0.5">
              <p className="font-medium text-sm">Running local quality profile on v{version.seq}</p>
              <p className="text-xs text-muted-foreground">
                {progress?.label ?? 'Evaluating columns and dataset structure...'}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleCancel}
              data-testid="quality-cancel-button"
            >
              <X aria-hidden />
              Cancel
            </Button>
          </div>
          <Progress value={progress?.percent ?? 10} aria-label="Profiling progress" />
        </section>
      )}

      {/* Cancellation notice */}
      {cancelledNotice && !running && (
        <div
          role="status"
          data-testid="quality-cancelled-notice"
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warning/40 bg-warning/10 p-3.5 text-sm"
        >
          <span>Quality profiling was cancelled. No incomplete report was saved.</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={engineState.status !== 'ready' || lockState === 'held-elsewhere'}
            onClick={() => void executeProfile('auto')}
          >
            <Play aria-hidden />
            Run quality profile
          </Button>
        </div>
      )}

      {/* Error banner */}
      {runError && !running && (
        <div
          role="alert"
          data-testid="quality-error-banner"
          className="space-y-2 rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm"
        >
          <p className="font-medium">Quality profiling could not finish.</p>
          <p className="text-xs text-muted-foreground">
            Your source data and committed dataset version were not modified. Try running again or switching to sampled
            mode on large files.
          </p>
          <details className="text-xs">
            <summary className="cursor-pointer font-medium">Technical details</summary>
            <pre className="mt-1 overflow-x-auto whitespace-pre-wrap font-mono text-[11px]">{runError}</pre>
          </details>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={engineState.status !== 'ready' || lockState === 'held-elsewhere'}
            onClick={() => void executeProfile('auto')}
          >
            Retry profiling
          </Button>
        </div>
      )}

      {/* Empty state if not yet profiled and not currently running */}
      {!loadingStored && !running && !activeReport && (
        <div className="space-y-3 rounded-xl border border-dashed p-6" data-testid="quality-empty-state">
          <div className="space-y-1">
            <h2 className="font-semibold text-base">No quality report recorded for v{version.seq} yet</h2>
            <p className="max-w-xl text-sm text-muted-foreground">
              Run a read-only quality profile to inspect completeness, duplicates, formatting variants, date ranges,
              outlier candidates, and likely identifier columns. Source data is never changed.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            disabled={engineState.status !== 'ready' || lockState === 'held-elsewhere'}
            onClick={() => void executeProfile('auto')}
            data-testid="quality-run-button"
          >
            <Play aria-hidden />
            Run quality profile
          </Button>
        </div>
      )}

      {/* Completed Quality Report */}
      {activeReport && (
        <>
          {/* Header & Toolbar */}
          <section
            className="space-y-3 rounded-xl border bg-card p-4"
            aria-label="Quality report provenance and actions"
          >
            <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-semibold text-base">Quality report</h2>
                  <Badge variant="outline">v{activeReport.versionSeq}</Badge>
                  <Badge variant={activeReport.sampling.mode === 'sampled' ? 'warning' : 'success'}>
                    {activeReport.sampling.mode === 'sampled' ? 'Sampled + exact linear' : 'Exact full scan'}
                  </Badge>
                  <Badge variant="secondary" data-testid="quality-as-of-badge">
                    asOfDate: {activeReport.asOfDate}
                  </Badge>
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                  <span className="inline-flex items-center gap-1 font-mono">
                    {activeReport.rowChecksum.format}: {activeReport.rowChecksum.sha256.slice(0, 12)}...
                    <button
                      type="button"
                      aria-label="Copy version row checksum"
                      className="rounded p-0.5 hover:bg-muted focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                      onClick={() => {
                        void navigator.clipboard?.writeText(activeReport.rowChecksum.sha256);
                        setCopiedChecksum(true);
                        setTimeout(() => setCopiedChecksum(false), 1500);
                      }}
                    >
                      <Copy aria-hidden className="size-3" />
                    </button>
                    {copiedChecksum && <span className="text-success">Copied</span>}
                  </span>
                  <span className="tabular-nums">
                    Computed {new Date(activeReport.createdAt).toLocaleString()} ({activeReport.durationMs} ms)
                  </span>
                  {history.length > 1 && (
                    <label className="inline-flex items-center gap-1.5">
                      <span>Report history:</span>
                      <select
                        aria-label="Select historical quality report"
                        value={activeReport.id}
                        onChange={(e) => setSelectedReportId(e.target.value)}
                        className="rounded border border-input bg-background px-1.5 py-0.5 text-xs text-foreground"
                        data-testid="quality-history-select"
                      >
                        {history.map((item, idx) => (
                          <option key={item.id} value={item.id}>
                            #{history.length - idx}: {new Date(item.createdAt).toLocaleTimeString()} (
                            {item.report.sampling.mode}, {item.asOfDate})
                          </option>
                        ))}
                      </select>
                    </label>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setConfigOpen((prev) => !prev)}
                  data-testid="quality-options-toggle"
                >
                  <SlidersHorizontal aria-hidden />
                  Options & keys
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={running || engineState.status !== 'ready' || lockState === 'held-elsewhere'}
                  onClick={() => void executeProfile('auto')}
                  data-testid="quality-rerun-button"
                >
                  <RefreshCw aria-hidden />
                  Rerun profile
                </Button>
                {(activeReport.sampling.mode === 'sampled' || version.rowCount > LARGE_PROFILE_ROW_THRESHOLD) && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={running || engineState.status !== 'ready' || lockState === 'held-elsewhere'}
                    onClick={() => void executeProfile('exact')}
                    data-testid="quality-exact-scan-button"
                  >
                    Run exact full scan
                  </Button>
                )}
                <DropdownMenu modal={false}>
                  <DropdownMenuTrigger asChild>
                    <Button type="button" size="sm" variant="default" data-testid="quality-export-trigger">
                      <Download aria-hidden />
                      Export report
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuLabel>Download quality report</DropdownMenuLabel>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => handleExport('json')} data-testid="export-quality-json">
                      JSON (full report + evidence)
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => handleExport('csv')} data-testid="export-quality-csv">
                      CSV (formula-safe metrics & findings)
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => handleExport('md')} data-testid="export-quality-md">
                      Markdown (.md)
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => handleExport('html')} data-testid="export-quality-html">
                      Standalone HTML (.html)
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>

            {/* Sampling & Approximation Disclosure */}
            <div
              data-testid="quality-sampling-banner"
              className={`flex items-start gap-2 rounded-lg border px-3 py-2 text-xs ${
                activeReport.sampling.mode === 'sampled'
                  ? 'border-warning/40 bg-warning/10 text-foreground'
                  : 'border-border bg-muted/40 text-muted-foreground'
              }`}
            >
              <Info aria-hidden className="mt-0.5 size-3.5 shrink-0 text-primary" />
              <span>{activeReport.sampling.description}</span>
            </div>

            {/* Profiling Options & Custom Key Uniqueness Checks */}
            {configOpen && (
              <div
                data-testid="quality-options-panel"
                className="space-y-4 rounded-lg border bg-background p-4 text-sm"
              >
                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="space-y-1.5">
                    <label htmlFor="quality-as-of-input" className="block font-medium text-xs">
                      Reference date (asOfDate) for future-date checks
                    </label>
                    <Input
                      id="quality-as-of-input"
                      type="date"
                      value={asOfDate}
                      onChange={(e) => setAsOfDate(e.target.value)}
                      className="max-w-[200px]"
                      data-testid="quality-as-of-input"
                    />
                    <p className="text-xs text-muted-foreground">
                      Retained with the report so future-date checks remain deterministic on rerun.
                    </p>
                  </div>

                  <div className="space-y-2">
                    <p className="font-medium text-xs">Custom uniqueness checks (single or composite keys)</p>
                    <p className="text-xs text-muted-foreground">
                      Likely identifier columns are checked automatically. Select one or more columns below to verify a
                      custom single or composite key.
                    </p>
                    <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto rounded-md border p-2">
                      {userColumns.map((col) => {
                        const checked = pendingKeyCols.includes(col.name);
                        return (
                          <label
                            key={col.name}
                            className={`inline-flex cursor-pointer items-center gap-1.5 rounded border px-2 py-0.5 font-mono text-xs ${
                              checked
                                ? 'border-primary bg-primary/10 text-foreground'
                                : 'border-border bg-muted/40 text-muted-foreground'
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                if (e.target.checked) setPendingKeyCols((prev) => [...prev, col.name]);
                                else setPendingKeyCols((prev) => prev.filter((c) => c !== col.name));
                              }}
                            />
                            <span>{col.name}</span>
                          </label>
                        );
                      })}
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="xs"
                        variant="outline"
                        disabled={pendingKeyCols.length === 0}
                        onClick={handleAddKeyCheck}
                        data-testid="add-key-check-button"
                      >
                        <KeyRound aria-hidden />
                        Add key check ({pendingKeyCols.length} selected)
                      </Button>
                      <Button
                        type="button"
                        size="xs"
                        variant="default"
                        disabled={running || engineState.status !== 'ready' || lockState === 'held-elsewhere'}
                        onClick={() => void executeProfile('auto')}
                        data-testid="apply-quality-options-button"
                      >
                        Apply & rerun profile
                      </Button>
                    </div>
                    {customKeyChecks.length > 0 && (
                      <ul className="flex flex-wrap gap-1.5 pt-1">
                        {customKeyChecks.map((cols, idx) => (
                          <li
                            key={cols.join('|')}
                            className="inline-flex items-center gap-1 rounded-md border bg-secondary px-2 py-0.5 font-mono text-xs"
                          >
                            <span>{cols.join(' + ')}</span>
                            <button
                              type="button"
                              aria-label={`Remove key check ${cols.join(' + ')}`}
                              onClick={() => handleRemoveKeyCheck(idx)}
                              className="rounded p-0.5 hover:bg-muted"
                            >
                              <X aria-hidden className="size-3" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              </div>
            )}
          </section>

          {/* Factual Dataset Summary Strip (explicitly NO arbitrary quality score) */}
          <section
            aria-label="Factual dataset quality summary"
            data-testid="quality-summary-strip"
            className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4"
          >
            <div className="rounded-xl border bg-card p-3.5">
              <p className="text-xs text-muted-foreground">Cell completeness (exact)</p>
              <p className="mt-1 font-semibold text-xl tabular-nums">
                {activeReport.summary.completenessPct.toFixed(2)}%
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {activeReport.summary.totalNullCells.toLocaleString('en-US')} null cells across{' '}
                {activeReport.summary.columnsWithNulls} of {activeReport.summary.totalColumns} columns
                {activeReport.summary.emptyRowCount > 0 ? ` · ${activeReport.summary.emptyRowCount} empty rows` : ''}
              </p>
            </div>

            <div className="rounded-xl border bg-card p-3.5">
              <p className="text-xs text-muted-foreground">Findings by severity</p>
              <p className="mt-1 font-semibold text-xl tabular-nums">{activeReport.summary.totalIssues}</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5 text-xs tabular-nums">
                <Badge variant={activeReport.summary.issueCountsBySeverity.high > 0 ? 'destructive' : 'outline'}>
                  High: {activeReport.summary.issueCountsBySeverity.high}
                </Badge>
                <Badge variant={activeReport.summary.issueCountsBySeverity.medium > 0 ? 'warning' : 'outline'}>
                  Med: {activeReport.summary.issueCountsBySeverity.medium}
                </Badge>
                <Badge variant="secondary">Low: {activeReport.summary.issueCountsBySeverity.low}</Badge>
                <Badge variant="info">Info: {activeReport.summary.issueCountsBySeverity.info}</Badge>
              </div>
            </div>

            <div className="rounded-xl border bg-card p-3.5">
              <p className="text-xs text-muted-foreground">Exact duplicate rows</p>
              <p className="mt-1 font-semibold text-xl tabular-nums">
                {activeReport.summary.exactDuplicateStatus === 'exact'
                  ? activeReport.summary.exactDuplicateRowCount.toLocaleString('en-US')
                  : 'Skipped'}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {activeReport.summary.exactDuplicateStatus === 'exact'
                  ? `${activeReport.summary.exactDuplicateGroupCount.toLocaleString('en-US')} groups (${activeReport.summary.exactDuplicateInvolvedRows.toLocaleString('en-US')} rows involved)`
                  : 'Skipped safely due to browser memory limit'}
              </p>
            </div>

            <div className="rounded-xl border bg-card p-3.5">
              <p className="text-xs text-muted-foreground">Import parse integrity</p>
              <p className="mt-1 font-semibold text-xl tabular-nums">
                {(activeReport.summary.castFailureCount + activeReport.summary.rejectCount).toLocaleString('en-US')}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                {activeReport.summary.castFailureCount.toLocaleString('en-US')} cast failures ·{' '}
                {activeReport.summary.rejectCount.toLocaleString('en-US')} rejected lines
              </p>
            </div>
          </section>

          {/* Key Uniqueness Check Results */}
          {activeReport.keyCheckResults.length > 0 && (
            <section className="space-y-2 rounded-xl border bg-card p-4" aria-label="Key uniqueness checks">
              <h3 className="font-semibold text-sm">Identifier and key uniqueness checks</h3>
              <div className="flex flex-wrap gap-2">
                {activeReport.keyCheckResults.map((kc) => (
                  <div
                    key={`${kc.kind}-${kc.columns.join('|')}`}
                    data-testid={`key-check-${kc.columns.join('_')}`}
                    className="inline-flex items-center gap-2 rounded-lg border bg-background px-2.5 py-1.5 text-xs"
                  >
                    <KeyRound aria-hidden className="size-3.5 text-muted-foreground" />
                    <span className="font-mono font-medium">{kc.columns.join(' + ')}</span>
                    <Badge variant="outline">{kc.kind === 'user_selected' ? 'Custom key' : 'Identifier'}</Badge>
                    {kc.status === 'unique' ? (
                      <Badge variant="success">Unique</Badge>
                    ) : kc.status === 'duplicates_found' ? (
                      <Badge variant="destructive">
                        {kc.extraDuplicateRowCount.toLocaleString('en-US')} extra ({kc.duplicateGroupCount} groups)
                      </Badge>
                    ) : (
                      <Badge variant="warning">Skipped (memory guard)</Badge>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Findings Section */}
          <section className="space-y-3" aria-label="Quality findings and indicators">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <h3 className="font-semibold text-base">
                Findings and indicators ({filteredIssues.length}
                {filteredIssues.length !== activeReport.issues.length ? ` of ${activeReport.issues.length}` : ''})
              </h3>
              <div className="flex flex-wrap items-center gap-2">
                <fieldset
                  className="flex flex-wrap items-center gap-1 border-0 p-0"
                  aria-label="Filter findings by severity"
                >
                  {(['all', 'high', 'medium', 'low', 'info'] as const).map((sev) => (
                    <Button
                      key={sev}
                      type="button"
                      size="xs"
                      variant={severityFilter === sev ? 'default' : 'outline'}
                      onClick={() => setSeverityFilter(sev)}
                      data-testid={`severity-filter-${sev}`}
                    >
                      {sev === 'all' ? 'All' : sev.charAt(0).toUpperCase() + sev.slice(1)}
                    </Button>
                  ))}
                </fieldset>
                <Input
                  type="search"
                  placeholder="Filter by column or issue..."
                  aria-label="Filter findings"
                  value={issueQuery}
                  onChange={(e) => setIssueQuery(e.target.value)}
                  className="h-8 w-52 text-xs"
                />
              </div>
            </div>

            {activeReport.issues.length === 0 ? (
              <div
                data-testid="quality-zero-issues"
                className="flex items-start gap-2.5 rounded-xl border border-success/40 bg-success/10 p-4 text-sm"
              >
                <CheckCircle2 aria-hidden className="mt-0.5 size-4 shrink-0 text-success" />
                <div>
                  <p className="font-medium">No data quality findings or advisory hints triggered</p>
                  <p className="text-xs text-muted-foreground">
                    Checked all {activeReport.summary.totalColumns} columns across{' '}
                    {activeReport.summary.totalRows.toLocaleString('en-US')} rows against asOfDate{' '}
                    {activeReport.asOfDate}.
                  </p>
                </div>
              </div>
            ) : filteredIssues.length === 0 ? (
              <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">
                No findings match the current filter.
              </p>
            ) : (
              <div className="space-y-2" data-testid="quality-issues-list">
                {filteredIssues.map((iss) => {
                  const isOpen = expandedIssueIds.has(iss.id);
                  return (
                    <article
                      key={iss.id}
                      data-testid={`quality-issue-${iss.kind}`}
                      className="rounded-xl border bg-card"
                    >
                      <button
                        type="button"
                        aria-expanded={isOpen}
                        onClick={() => toggleIssue(iss.id)}
                        className="flex w-full items-start justify-between gap-3 p-3.5 text-left transition-colors hover:bg-muted/35 focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                      >
                        <div className="min-w-0 space-y-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <SeverityIcon severity={iss.severity} />
                            <Badge variant={severityBadgeVariant(iss.severity)}>{iss.severity}</Badge>
                            <Badge variant="outline">{classificationLabel(iss.classification)}</Badge>
                            {iss.isApproximate && <Badge variant="warning">Sampled / Approx.</Badge>}
                            <span className="font-medium text-sm text-foreground">{iss.title}</span>
                          </div>
                          <p className="text-xs text-muted-foreground">{iss.description}</p>
                        </div>
                        <div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground tabular-nums">
                          <span>
                            {iss.affectedRowCount.toLocaleString('en-US')} rows ({iss.affectedRowPct.toFixed(1)}%)
                          </span>
                          {isOpen ? (
                            <ChevronDown aria-hidden className="size-4" />
                          ) : (
                            <ChevronRight aria-hidden className="size-4" />
                          )}
                        </div>
                      </button>

                      {isOpen && (
                        <div className="space-y-3 border-t bg-background/60 p-3.5 text-xs">
                          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                            <div>
                              <span className="text-muted-foreground">Detection method: </span>
                              <code className="font-mono">{iss.method.name}</code>
                            </div>
                            <div>
                              <span className="text-muted-foreground">Scope: </span>
                              <span>
                                {iss.evaluationScope.replaceAll('_', ' ')} (n = {iss.sampleSize.toLocaleString('en-US')}
                                )
                              </span>
                            </div>
                            <div>
                              <span className="text-muted-foreground">Affected columns: </span>
                              <span className="font-mono">
                                {iss.columns.length > 0 ? iss.columns.join(', ') : `All (${iss.affectedColumnCount})`}
                              </span>
                            </div>
                            <div>
                              <span className="text-muted-foreground">Precision: </span>
                              <span>{iss.isApproximate ? 'Approximate / Sampled' : 'Exact'}</span>
                            </div>
                          </div>

                          <p className="rounded-lg border bg-muted/40 px-3 py-2 text-muted-foreground">
                            <strong className="text-foreground">Limitation: </strong>
                            {iss.caveat}
                          </p>

                          {iss.examples.length > 0 && (
                            <div className="space-y-1.5">
                              <p className="font-medium text-foreground">Representative examples</p>
                              <div className="overflow-x-auto rounded-lg border bg-background">
                                <table className="w-full text-left text-xs">
                                  <thead className="border-b bg-muted/60 text-muted-foreground">
                                    <tr>
                                      <th className="px-2.5 py-1.5 font-medium">Source ref</th>
                                      <th className="px-2.5 py-1.5 font-medium">Value</th>
                                      <th className="px-2.5 py-1.5 font-medium">Evidence detail</th>
                                      <th className="px-2.5 py-1.5 text-right font-medium">Inspect</th>
                                    </tr>
                                  </thead>
                                  <tbody className="divide-y">
                                    {iss.examples.map((ex, idx) => (
                                      <tr
                                        key={`${iss.id}-${ex.rowId ?? 'none'}-${ex.srcRef ?? ''}-${ex.value ?? ''}-${ex.detail}`}
                                      >
                                        <td className="whitespace-nowrap px-2.5 py-1.5 font-mono text-muted-foreground tabular-nums">
                                          {ex.srcRef ?? (ex.rowId !== null ? `row ${ex.rowId}` : 'n/a')}
                                        </td>
                                        <td
                                          className="max-w-[220px] truncate px-2.5 py-1.5 font-mono"
                                          title={ex.value ?? 'NULL'}
                                        >
                                          {ex.value === null ? (
                                            <span className="italic text-muted-foreground">NULL</span>
                                          ) : (
                                            ex.value
                                          )}
                                        </td>
                                        <td className="px-2.5 py-1.5">{ex.detail}</td>
                                        <td className="whitespace-nowrap px-2.5 py-1.5 text-right">
                                          {ex.rowId !== null ? (
                                            <Button
                                              type="button"
                                              size="xs"
                                              variant="ghost"
                                              onClick={() => {
                                                if (ex.rowId !== null) onInspectRow(ex.rowId);
                                              }}
                                              data-testid={`inspect-row-${iss.kind}-${idx}`}
                                            >
                                              <ExternalLink aria-hidden />
                                              Row {ex.rowId}
                                            </Button>
                                          ) : (
                                            <span className="text-muted-foreground">-</span>
                                          )}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </section>

          {/* Column-by-Column Quality Breakdown */}
          <section className="space-y-3" aria-label="Column-by-column quality breakdown">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-base">Column profiles ({activeReport.columns.length})</h3>
              <p className="text-xs text-muted-foreground">
                Select any column row to inspect distributions, quantiles, text lengths, and top values.
              </p>
            </div>

            <div className="overflow-x-auto rounded-xl border bg-background">
              <table className="w-full text-left text-xs" data-testid="quality-columns-table">
                <thead className="border-b bg-muted/60 text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">Column</th>
                    <th className="px-3 py-2 font-medium">Type / Role</th>
                    <th className="px-3 py-2 font-medium">Completeness</th>
                    <th className="px-3 py-2 text-right font-medium">Distinct</th>
                    <th className="px-3 py-2 text-right font-medium">Cast failures</th>
                    <th className="px-3 py-2 font-medium">Summary</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {activeReport.columns.map((col) => {
                    const isSelected = selectedColumnName === col.name;
                    return (
                      <tr
                        key={col.name}
                        className={`cursor-pointer transition-colors hover:bg-muted/35 ${isSelected ? 'bg-primary/5' : ''}`}
                        onClick={() => setSelectedColumnName((prev) => (prev === col.name ? null : col.name))}
                        data-testid={`quality-col-row-${col.name}`}
                      >
                        <td className="px-3 py-2">
                          <button
                            type="button"
                            className="inline-flex items-center gap-1.5 font-mono font-medium text-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring"
                            aria-expanded={isSelected}
                          >
                            {isSelected ? (
                              <ChevronDown aria-hidden className="size-3.5 text-primary" />
                            ) : (
                              <ChevronRight aria-hidden className="size-3.5 text-muted-foreground" />
                            )}
                            <span>{col.name}</span>
                          </button>
                          {col.identifierHint.isLikelyIdentifier && col.role !== 'identifier' && (
                            <Badge variant="info" className="ml-2">
                              Likely ID
                            </Badge>
                          )}
                        </td>
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1">
                            <Badge variant="outline">{col.type}</Badge>
                            <Badge variant="secondary">{col.role}</Badge>
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <CompletenessBar
                            nullPct={col.nullPct}
                            label={`${col.name}: ${(100 - col.nullPct).toFixed(1)}% non-null`}
                          />
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          <span>{col.distinctCount.toLocaleString('en-US')}</span>
                          {col.distinctIsApproximate && (
                            <Badge variant="warning" className="ml-1.5">
                              Approx.
                            </Badge>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {col.castFailureCount > 0 ? (
                            <Badge variant="warning">{col.castFailureCount.toLocaleString('en-US')}</Badge>
                          ) : (
                            <span className="text-muted-foreground">0</span>
                          )}
                        </td>
                        <td className="max-w-[260px] truncate px-3 py-2 font-mono text-muted-foreground">
                          {col.nonNullCount === 0
                            ? 'All null'
                            : col.numeric
                              ? `min ${col.numeric.min ?? 'n/a'} · med ${fmtStatNum(col.numeric.median)} · max ${col.numeric.max ?? 'n/a'}`
                              : col.temporal
                                ? `${col.temporal.minDate ?? 'n/a'} to ${col.temporal.maxDate ?? 'n/a'}`
                                : col.text
                                  ? `len ${col.text.minLength ?? 0}..${col.text.maxLength ?? 0}${col.topValues[0] ? ` · top: ${col.topValues[0].value}` : ''}`
                                  : col.topValues
                                      .slice(0, 2)
                                      .map((t) => `${t.value} (${t.count})`)
                                      .join(', ')}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Selected Column Inspector */}
            {selectedColumn && (
              <section
                aria-label={`Column detail inspector for ${selectedColumn.name}`}
                data-testid="quality-column-inspector"
                className="space-y-4 rounded-xl border bg-card p-4"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="font-mono font-semibold text-sm">{selectedColumn.name}</h4>
                    <Badge variant="outline">{selectedColumn.sqlType}</Badge>
                    <Badge variant="secondary">{selectedColumn.role}</Badge>
                    {selectedColumn.distinctIsApproximate && (
                      <Badge variant="warning">Distinct count: HyperLogLog approx.</Badge>
                    )}
                  </div>
                  <Button type="button" size="xs" variant="ghost" onClick={() => setSelectedColumnName(null)}>
                    Close inspector
                  </Button>
                </div>

                <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
                  <div>
                    <p className="text-muted-foreground">Non-null / Null</p>
                    <p className="font-mono font-medium tabular-nums">
                      {selectedColumn.nonNullCount.toLocaleString('en-US')} /{' '}
                      {selectedColumn.nullCount.toLocaleString('en-US')} ({selectedColumn.nullPct.toFixed(2)}%)
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">
                      Distinct ({selectedColumn.distinctIsApproximate ? 'HLL approx.' : 'exact'})
                    </p>
                    <p className="font-mono font-medium tabular-nums">
                      {selectedColumn.distinctCount.toLocaleString('en-US')}
                      {selectedColumn.uniquenessPct !== null ? ` (${selectedColumn.uniquenessPct.toFixed(1)}%)` : ''}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Empty strings</p>
                    <p className="font-mono font-medium tabular-nums">
                      {selectedColumn.emptyStringCount === null
                        ? 'n/a (non-text)'
                        : selectedColumn.emptyStringCount.toLocaleString('en-US')}
                    </p>
                  </div>
                  <div>
                    <p className="text-muted-foreground">Original header</p>
                    <p className="truncate font-mono font-medium" title={selectedColumn.originalHeader}>
                      {selectedColumn.originalHeader}
                    </p>
                  </div>
                </div>

                {selectedColumn.numeric && (
                  <div className="grid grid-cols-1 gap-4 border-t pt-4 lg:grid-cols-2">
                    <div className="space-y-2 text-xs">
                      <p className="font-medium text-foreground">
                        Numeric statistics
                        {selectedColumn.numeric.quantilesAreSampled
                          ? ' (quantiles sampled; min/max/mean/std exact)'
                          : ' (exact)'}
                      </p>
                      <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 font-mono tabular-nums">
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Min / Max</dt>
                          <dd>
                            {selectedColumn.numeric.min ?? 'n/a'} / {selectedColumn.numeric.max ?? 'n/a'}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Mean / Std dev</dt>
                          <dd>
                            {fmtStatNum(selectedColumn.numeric.mean)} / {fmtStatNum(selectedColumn.numeric.stdDev)}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">p05 / p25</dt>
                          <dd>
                            {fmtStatNum(selectedColumn.numeric.p05)} / {fmtStatNum(selectedColumn.numeric.p25)}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Median (p50)</dt>
                          <dd>{fmtStatNum(selectedColumn.numeric.median)}</dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">p75 / p95</dt>
                          <dd>
                            {fmtStatNum(selectedColumn.numeric.p75)} / {fmtStatNum(selectedColumn.numeric.p95)}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">IQR / MAD</dt>
                          <dd>
                            {fmtStatNum(selectedColumn.numeric.iqr)} / {fmtStatNum(selectedColumn.numeric.mad)}
                          </dd>
                        </div>
                      </dl>
                      {selectedColumn.numeric.outlierSummary && (
                        <p className="text-muted-foreground">
                          Outlier candidates (advisory):{' '}
                          {selectedColumn.numeric.outlierSummary.skippedReason ??
                            `${selectedColumn.numeric.outlierSummary.iqrCount} IQR, ${selectedColumn.numeric.outlierSummary.madCount} MAD (|z| > ${selectedColumn.numeric.outlierSummary.madThreshold})`}
                        </p>
                      )}
                    </div>
                    <MiniHistogramSvg
                      columnName={selectedColumn.name}
                      bins={selectedColumn.numeric.histogram}
                      binningMethod={selectedColumn.numeric.histogramBinningMethod}
                      isSampled={selectedColumn.numeric.quantilesAreSampled}
                    />
                  </div>
                )}

                {selectedColumn.text && (
                  <div className="grid grid-cols-1 gap-4 border-t pt-4 lg:grid-cols-2">
                    <div className="space-y-1.5 text-xs">
                      <p className="font-medium text-foreground">Text characteristics</p>
                      <dl className="space-y-1 font-mono tabular-nums">
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Length (min / avg / max)</dt>
                          <dd>
                            {selectedColumn.text.minLength ?? 'n/a'} / {fmtStatNum(selectedColumn.text.avgLength, 1)} /{' '}
                            {selectedColumn.text.maxLength ?? 'n/a'} chars
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">
                            Leading or trailing whitespace{' '}
                            {selectedColumn.text.whitespaceIsSampled ? '(sampled)' : '(exact)'}
                          </dt>
                          <dd>{selectedColumn.text.leadingTrailingWhitespaceCount.toLocaleString('en-US')}</dd>
                        </div>
                      </dl>
                      {selectedColumn.identifierHint.reasons.length > 0 && (
                        <p className="pt-1 text-muted-foreground">
                          <strong className="text-foreground">Identifier signals: </strong>
                          {selectedColumn.identifierHint.reasons.join(' ')}
                        </p>
                      )}
                    </div>
                    <TopValuesBars
                      columnName={selectedColumn.name}
                      topValues={selectedColumn.topValues}
                      otherCount={selectedColumn.otherCount}
                      isSampled={selectedColumn.topValuesAreSampled}
                    />
                  </div>
                )}

                {selectedColumn.temporal && (
                  <div className="grid grid-cols-1 gap-4 border-t pt-4 lg:grid-cols-2">
                    <div className="space-y-1.5 text-xs">
                      <p className="font-medium text-foreground">Temporal bounds (asOfDate {activeReport.asOfDate})</p>
                      <dl className="space-y-1 font-mono tabular-nums">
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Earliest / Latest</dt>
                          <dd>
                            {selectedColumn.temporal.minDate ?? 'n/a'} to {selectedColumn.temporal.maxDate ?? 'n/a'}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">Span</dt>
                          <dd>
                            {selectedColumn.temporal.spanDays === null
                              ? 'n/a'
                              : `${selectedColumn.temporal.spanDays.toLocaleString('en-US')} days`}
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt className="font-sans text-muted-foreground">After asOfDate / Before 1900-01-01</dt>
                          <dd>
                            {selectedColumn.temporal.futureDateCount.toLocaleString('en-US')} /{' '}
                            {selectedColumn.temporal.implausiblePastDateCount.toLocaleString('en-US')}
                          </dd>
                        </div>
                      </dl>
                    </div>
                    <TopValuesBars
                      columnName={selectedColumn.name}
                      topValues={selectedColumn.topValues}
                      otherCount={selectedColumn.otherCount}
                      isSampled={selectedColumn.topValuesAreSampled}
                    />
                  </div>
                )}

                {!selectedColumn.numeric && !selectedColumn.text && !selectedColumn.temporal && (
                  <div className="border-t pt-4">
                    <TopValuesBars
                      columnName={selectedColumn.name}
                      topValues={selectedColumn.topValues}
                      otherCount={selectedColumn.otherCount}
                      isSampled={selectedColumn.topValuesAreSampled}
                    />
                  </div>
                )}
              </section>
            )}
          </section>

          {/* Evidence Record Inspector */}
          <section className="rounded-xl border bg-card p-4" aria-label="Evidence record">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs">
                <FileSearch aria-hidden className="size-4 text-primary" />
                <span className="font-medium text-foreground">Traceability & EvidenceRecord</span>
                <code className="font-mono text-muted-foreground">{activeReport.evidenceId}</code>
              </div>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setShowEvidence((prev) => !prev)}
                data-testid="toggle-evidence-button"
              >
                {showEvidence ? 'Hide evidence' : 'Inspect evidence'}
              </Button>
            </div>
            {showEvidence && (
              <div className="mt-3 space-y-2 border-t pt-3 text-xs" data-testid="quality-evidence-panel">
                {evidence ? (
                  <>
                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-3 font-mono">
                      <div>
                        <span className="font-sans text-muted-foreground">Method: </span>
                        {evidence.method.name} v{evidence.method.version}
                      </div>
                      <div>
                        <span className="font-sans text-muted-foreground">Row counts: </span>
                        used {evidence.rowCounts.used.toLocaleString('en-US')} /{' '}
                        {evidence.rowCounts.datasetRows.toLocaleString('en-US')}
                      </div>
                      <div>
                        <span className="font-sans text-muted-foreground">Engine: </span>
                        DuckDB {evidence.engine.duckdb}
                      </div>
                    </div>
                    <div>
                      <p className="font-medium text-foreground">Assumptions</p>
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                        {evidence.assumptions.map((a) => (
                          <li key={a}>{a}</li>
                        ))}
                      </ul>
                    </div>
                    {evidence.diagnostics.warnings.length > 0 && (
                      <div>
                        <p className="font-medium text-warning">Diagnostics warnings</p>
                        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-muted-foreground">
                          {evidence.diagnostics.warnings.map((w) => (
                            <li key={w}>{w}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="text-muted-foreground">Evidence record not loaded.</p>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
