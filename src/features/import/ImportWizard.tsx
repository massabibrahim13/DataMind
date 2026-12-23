import { Link, useNavigate } from '@tanstack/react-router';
import { AlertTriangle, ArrowLeft, Check, FileSpreadsheet, FileText, Info, Upload } from 'lucide-react';
import { type ChangeEvent, type DragEvent, useCallback, useEffect, useRef, useState } from 'react';
import { getLoadedEngine, useEngineState } from '@/app/engine';
import type { DetectOverrides } from '@/engine/ingest/detect';
import type { IngestDuckDb, IngestDuckDbConnection } from '@/engine/ingest/duckdb-types';
import { IngestError } from '@/engine/ingest/errors';
import { suggestDatasetName } from '@/engine/ingest/names';
import { importFromSpec } from '@/engine/ingest/pipeline';
import type {
  ColumnType,
  DetectionReport,
  ImportColumnSpec,
  ImportSpec,
  NeedsDecision,
  TextEncoding,
} from '@/engine/ingest/specs';
import { DEFAULT_PROJECT_ID } from '@/engine/storage/db';
import { getOpfsRoot, removeOpfsEntry, tmpFileSegments } from '@/engine/storage/opfs';
import { formatBytes, useWorkspace } from '@/features/storage/workspace';
import { Badge } from '@/ui/badge';
import { Button } from '@/ui/button';
import { Input } from '@/ui/input';
import { Progress } from '@/ui/progress';
import { Select } from '@/ui/select';
import { createIngestWorkerSession, type IngestWorkerSession } from '@/workers/ingest-client';
import { IngestErrorCard } from './IngestErrorCard';

type WizardStep = 1 | 2 | 3;

interface StagingSessionState {
  readonly sourceId: string;
  readonly existingSourceId?: string;
  readonly tmpOriginalSegments?: readonly string[];
  readonly fileName: string;
  readonly byteSize: number;
  readonly sha256: string;
}

const COLUMN_TYPES: ReadonlyArray<{ value: ColumnType; label: string }> = [
  { value: 'text', label: 'Text' },
  { value: 'integer', label: 'Integer' },
  { value: 'decimal', label: 'Decimal' },
  { value: 'date', label: 'Date' },
  { value: 'datetime', label: 'Datetime' },
  { value: 'boolean', label: 'Boolean' },
];

const DELIMITERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: ',', label: 'Comma (,)' },
  { value: ';', label: 'Semicolon (;)' },
  { value: '\t', label: 'Tab (\\t)' },
  { value: '|', label: 'Pipe (|)' },
];

const ENCODINGS: ReadonlyArray<{ value: TextEncoding; label: string }> = [
  { value: 'utf-8', label: 'UTF-8' },
  { value: 'windows-1252', label: 'Windows-1252' },
  { value: 'iso-8859-1', label: 'ISO-8859-1 (Latin-1)' },
  { value: 'utf-16le', label: 'UTF-16 LE' },
  { value: 'utf-16be', label: 'UTF-16 BE' },
];

function makeId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function opfsPathToSegments(path: string): string[] {
  return path.split('/').filter((s) => s.length > 0);
}

export function ImportWizard({ initialSourceId }: { readonly initialSourceId?: string }) {
  const navigate = useNavigate();
  const engineState = useEngineState();
  const { db, lockState, lockController, refreshWorkspace } = useWorkspace();

  const sessionRef = useRef<IngestWorkerSession | null>(null);
  const tmpSegsRef = useRef<readonly string[] | undefined>(undefined);

  const [step, setStep] = useState<WizardStep>(1);
  const [dragActive, setDragActive] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [redetecting, setRedetecting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgressText, setImportProgressText] = useState<string>('');
  const [error, setError] = useState<Error | null>(null);

  const [staging, setStaging] = useState<StagingSessionState | null>(null);
  const [report, setReport] = useState<DetectionReport | null>(null);
  const [decisionHistory, setDecisionHistory] = useState<readonly NeedsDecision[]>([]);
  const [spec, setSpec] = useState<ImportSpec | null>(null);
  const [overrides, setOverrides] = useState<DetectOverrides>({});
  const [largeConfirmed, setLargeConfirmed] = useState(false);
  const [nullTokensDraft, setNullTokensDraft] = useState('');

  const cleanupTmpOriginal = useCallback(async () => {
    const segs = tmpSegsRef.current;
    tmpSegsRef.current = undefined;
    if (!segs) return;
    try {
      const root = await getOpfsRoot();
      await removeOpfsEntry(root, segs);
    } catch {
      // Ignore cleanup failures; startup recovery also sweeps /tmp.
    }
  }, []);

  const ensureWorker = useCallback((): IngestWorkerSession => {
    if (!sessionRef.current || sessionRef.current.cancelled) {
      sessionRef.current = createIngestWorkerSession();
    }
    return sessionRef.current;
  }, []);

  useEffect(() => {
    return () => {
      sessionRef.current?.dispose();
      sessionRef.current = null;
      void cleanupTmpOriginal();
    };
  }, [cleanupTmpOriginal]);

  // Support re-importing another sheet or table from an already stored workbook Source (Condition 5).
  useEffect(() => {
    if (!initialSourceId) return;
    let active = true;

    async function loadExistingSource(sourceId: string) {
      setScanning(true);
      setError(null);
      try {
        const src = await db.sources.get(sourceId);
        if (!src) {
          throw new IngestError({
            code: 'NO_DATA_FOUND',
            title: 'Stored workbook not found',
            explanation: 'This source file is no longer in local browser storage.',
            nextStep: 'Return to the Data Library and choose a file from your device.',
          });
        }
        const worker = ensureWorker();
        const opfsSegs = opfsPathToSegments(src.opfsPath);
        const res = await worker.redetect({
          sourceId: src.id,
          specId: makeId('spec'),
          opfsSegments: opfsSegs,
          fileName: src.fileName,
          sha256: src.sha256,
        });
        if (!active) return;
        setStaging({
          sourceId: src.id,
          existingSourceId: src.id,
          fileName: src.fileName,
          byteSize: src.byteSize,
          sha256: src.sha256,
        });
        setReport(res.report);
        setDecisionHistory(res.report.needsDecision);
        setSpec(res.proposedSpec);
        setNullTokensDraft(res.proposedSpec.nullTokens.join(', '));
        setLargeConfirmed(res.report.tier === 'comfortable');
        setStep(2);
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err : new Error(String(err)));
      } finally {
        if (active) setScanning(false);
      }
    }

    void loadExistingSource(initialSourceId);
    return () => {
      active = false;
    };
  }, [initialSourceId, db, ensureWorker]);

  const handleFileChosen = async (file: File) => {
    setError(null);
    setScanning(true);
    setOverrides({});
    setDecisionHistory([]);

    sessionRef.current?.dispose();
    sessionRef.current = createIngestWorkerSession();
    await cleanupTmpOriginal();

    const sourceId = makeId('src');
    const specId = makeId('spec');
    const tmpSegs = tmpFileSegments(`${sourceId}.original`);
    tmpSegsRef.current = tmpSegs;

    try {
      const res = await sessionRef.current.stageAndDetect({
        file,
        fileName: file.name,
        sourceId,
        specId,
        tmpOriginalSegments: tmpSegs,
      });

      setStaging({
        sourceId,
        tmpOriginalSegments: tmpSegs,
        fileName: file.name,
        byteSize: file.size,
        sha256: res.sha256,
      });
      setReport(res.report);
      setDecisionHistory(res.report.needsDecision);
      setSpec(res.proposedSpec);
      setNullTokensDraft(res.proposedSpec.nullTokens.join(', '));
      setLargeConfirmed(res.report.tier === 'comfortable');
      setStep(2);
    } catch (err) {
      await cleanupTmpOriginal();
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setScanning(false);
    }
  };

  const handleCancelActive = () => {
    sessionRef.current?.cancel();
    sessionRef.current = null;
    setScanning(false);
    setRedetecting(false);
    setImporting(false);
    setImportProgressText('');
    void cleanupTmpOriginal();
  };

  const applyOverrides = async (nextOverrides: DetectOverrides) => {
    if (!staging) return;
    setRedetecting(true);
    setError(null);
    setOverrides(nextOverrides);
    try {
      const worker = ensureWorker();
      const opfsSegs = staging.existingSourceId
        ? opfsPathToSegments((await db.sources.get(staging.existingSourceId))?.opfsPath ?? '')
        : staging.tmpOriginalSegments;

      const res = await worker.redetect({
        sourceId: staging.sourceId,
        specId: spec?.id ?? makeId('spec'),
        ...(opfsSegs && opfsSegs.length > 0 ? { opfsSegments: opfsSegs } : {}),
        fileName: staging.fileName,
        sha256: staging.sha256,
        overrides: nextOverrides,
      });
      setReport(res.report);
      setDecisionHistory((prev) => {
        const sheetChanged = nextOverrides.sheet !== undefined && nextOverrides.sheet !== overrides.sheet;
        const retained = sheetChanged ? prev.filter((d) => d.id === 'sheet_selection') : prev;
        const byId = new Map<string, NeedsDecision>();
        for (const d of retained) byId.set(d.id, d);
        for (const d of res.report.needsDecision) byId.set(d.id, d);
        return [...byId.values()];
      });
      setSpec((prev) => ({
        ...res.proposedSpec,
        datasetName:
          nextOverrides.datasetName ??
          (nextOverrides.sheet && prev
            ? suggestDatasetName(staging.fileName, nextOverrides.sheet)
            : (prev?.datasetName ?? res.proposedSpec.datasetName)),
        applyNullTokens: prev?.applyNullTokens ?? res.proposedSpec.applyNullTokens,
        nullTokens: prev?.nullTokens ?? res.proposedSpec.nullTokens,
      }));
      if (res.report.tier === 'comfortable') setLargeConfirmed(true);
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      setRedetecting(false);
    }
  };

  const updateDecision = (decisionId: string, value: string) => {
    const nextDecisions = { ...(overrides.decisions ?? {}), [decisionId]: value };
    const { regionId: _ignoredRegionId, ...restOverrides } = overrides;
    const nextOverrides: DetectOverrides = {
      ...(decisionId === 'sheet_selection' ? restOverrides : overrides),
      decisions: nextDecisions,
      ...(decisionId === 'delimiter' ? { delimiter: value } : {}),
      ...(decisionId === 'encoding' ? { encoding: value as TextEncoding } : {}),
      ...(decisionId === 'sheet_selection' ? { sheet: value } : {}),
      ...(decisionId === 'header_row' ? { hasHeader: value === 'has_header' } : {}),
    };
    void applyOverrides(nextOverrides);
  };

  const updateColumn = (index: number, patch: Partial<ImportColumnSpec>) => {
    setSpec((prev) => {
      if (!prev) return prev;
      const cols = prev.columns.map((c, idx) => (idx === index ? { ...c, ...patch } : c));
      return { ...prev, columns: cols };
    });
  };

  const handleRunImport = async () => {
    const loadedEngine = getLoadedEngine();
    if (!staging || !report || !spec) return;
    if (engineState.status !== 'ready' || !loadedEngine) return;
    if (report.needsDecision.length > 0) return;

    setImporting(true);
    setError(null);
    setImportProgressText('Staging and validating rows in DuckDB...');
    try {
      const root = await getOpfsRoot();
      const worker = ensureWorker();
      const parsedTokens = nullTokensDraft.split(',').map((t) => t.trim());

      const finalSpec: ImportSpec = {
        ...spec,
        nullTokens: spec.applyNullTokens ? parsedTokens : [],
        largeFileConfirmed: report.tier === 'large' ? largeConfirmed : true,
      };

      setImportProgressText('Writing immutable Parquet and computing dm-rowsha256-v1 checksum...');
      const result = await importFromSpec({
        projectId: DEFAULT_PROJECT_ID,
        metaDb: db,
        root,
        engine: {
          db: loadedEngine.db as unknown as IngestDuckDb,
          conn: loadedEngine.conn as unknown as IngestDuckDbConnection,
          duckdbVersion: loadedEngine.duckdbVersion,
        },
        worker,
        spec: finalSpec,
        tier: report.tier,
        ...(staging.existingSourceId
          ? { existingSourceId: staging.existingSourceId }
          : {
              newSource: {
                id: staging.sourceId,
                fileName: staging.fileName,
                byteSize: staging.byteSize,
                sha256: staging.sha256,
                detectedFormat: report.detectedFormat,
                tmpOriginalSegments: staging.tmpOriginalSegments ?? tmpFileSegments(`${staging.sourceId}.original`),
              },
            }),
        reportWarnings: report.warnings,
        srcRefKind: report.srcRefKind,
        lockController,
      });

      // Clear tmp ref so unmount does not attempt to delete a moved original file.
      tmpSegsRef.current = undefined;
      await refreshWorkspace();
      void navigate({
        to: '/library/$datasetId',
        params: { datasetId: result.dataset.id },
      });
    } catch (err) {
      setError(err instanceof Error ? err : new Error(String(err)));
      setImporting(false);
      setImportProgressText('');
    }
  };

  const deviceMem =
    typeof navigator !== 'undefined' && 'deviceMemory' in navigator
      ? Number((navigator as { deviceMemory?: number }).deviceMemory)
      : undefined;
  const isLowRam = deviceMem !== undefined && Number.isFinite(deviceMem) && deviceMem < 8;

  const isExcel =
    report?.detectedFormat === 'xlsx' || report?.detectedFormat === 'xlsm' || report?.detectedFormat === 'xls';

  const currentSheetMeta = report?.sheets?.find((s) => s.name === (overrides.sheet ?? report.selectedSheet));

  return (
    <div className="max-w-5xl space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-4">
        <div>
          <h1 className="font-semibold text-2xl">Import dataset</h1>
          <p className="mt-1 text-muted-foreground">
            Processed completely in this browser on this device. Nothing is uploaded.
          </p>
        </div>
        <Button asChild variant="outline" size="sm">
          <Link to="/library">
            <ArrowLeft aria-hidden />
            Back to Data Library
          </Link>
        </Button>
      </div>

      {/* 3-step indicator */}
      <ol className="grid grid-cols-1 gap-2 sm:grid-cols-3" aria-label="Import steps">
        {[
          { num: 1 as const, label: '1. Choose file' },
          { num: 2 as const, label: '2. Configure & resolve' },
          { num: 3 as const, label: '3. Confirm & import' },
        ].map((item) => {
          const active = step === item.num;
          const completed = step > item.num;
          return (
            <li
              key={item.num}
              className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-sm ${
                active
                  ? 'border-primary bg-primary/10 font-medium text-foreground'
                  : completed
                    ? 'border-success/40 bg-success/10 text-foreground'
                    : 'border-border bg-muted/30 text-muted-foreground'
              }`}
            >
              {completed && <Check aria-hidden className="size-4 text-success" />}
              <span>{item.label}</span>
            </li>
          );
        })}
      </ol>

      {error && (
        <IngestErrorCard
          error={error}
          {...(step === 1 ? {} : { actionLabel: 'Dismiss error', onAction: () => setError(null) })}
        />
      )}

      {/* STEP 1: Choose file */}
      {step === 1 && (
        <div className="space-y-4">
          <label
            htmlFor="dm-import-file-input"
            onDragOver={(e: DragEvent) => {
              e.preventDefault();
              setDragActive(true);
            }}
            onDragLeave={() => setDragActive(false)}
            onDrop={(e: DragEvent) => {
              e.preventDefault();
              setDragActive(false);
              const f = e.dataTransfer.files[0];
              if (f) void handleFileChosen(f);
            }}
            data-testid="import-dropzone"
            className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed p-8 text-center transition-colors focus-within:outline-2 focus-within:outline-solid focus-within:outline-ring focus-within:outline-offset-2 ${
              dragActive ? 'border-primary bg-primary/5' : 'border-border bg-card/40 hover:border-primary/60'
            }`}
          >
            <Upload aria-hidden className="mb-3 size-8 text-primary" />
            <span className="font-medium text-base">Drop a CSV, TSV, TXT, or Excel file here</span>
            <span className="mt-1 max-w-md text-sm text-muted-foreground">
              CSV, TSV, and TXT up to 400 MB / 5,000,000 rows; Excel (.xlsx, .xlsm, .xls) up to 100 MB / 8,000,000
              cells.
            </span>
            <span className="mt-4 inline-flex h-8 items-center justify-center gap-1.5 rounded-lg bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/85">
              Choose file from device
            </span>
            <input
              id="dm-import-file-input"
              data-testid="import-file-input"
              type="file"
              accept=".csv,.tsv,.txt,.xlsx,.xlsm,.xls,text/csv,text/tab-separated-values,text/plain,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.ms-excel.sheet.macroEnabled.12,application/vnd.ms-excel"
              disabled={scanning || lockState === 'held-elsewhere'}
              className="sr-only"
              onChange={(e: ChangeEvent<HTMLInputElement>) => {
                const file = e.target.files?.[0];
                if (file) void handleFileChosen(file);
                e.target.value = '';
              }}
            />
          </label>

          {scanning && (
            <div className="space-y-2 rounded-xl border bg-card p-4" data-testid="import-scanning">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-medium">Scanning container, computing SHA-256, and sniffing schema...</span>
                <Button size="sm" variant="outline" onClick={handleCancelActive}>
                  Cancel
                </Button>
              </div>
              <Progress label="Scanning file" />
            </div>
          )}
        </div>
      )}

      {/* STEP 2: Configure sheet, dialect, header & columns */}
      {step === 2 && report && spec && staging && (
        <div className="space-y-6" data-testid="import-step-2">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border bg-card p-4">
            <div className="flex min-w-0 items-start gap-3">
              {isExcel ? (
                <FileSpreadsheet aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
              ) : (
                <FileText aria-hidden className="mt-0.5 size-5 shrink-0 text-primary" />
              )}
              <div className="min-w-0 space-y-1">
                <p className="truncate font-medium">{staging.fileName}</p>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge variant="outline">{report.detectedFormat.toUpperCase()}</Badge>
                  <span className="tabular-nums">{formatBytes(staging.byteSize)}</span>
                  <span className="tabular-nums">
                    ~{report.estimatedRowCount.toLocaleString('en-US')} rows × {report.estimatedColumnCount} columns
                  </span>
                  <Badge variant={report.tier === 'large' ? 'warning' : 'info'}>
                    {report.tier === 'large' ? 'Large tier' : 'Comfortable tier'}
                  </Badge>
                  <span className="font-mono">SHA-256: {staging.sha256.slice(0, 12)}...</span>
                </div>
              </div>
            </div>
            {!staging.existingSourceId && (
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  handleCancelActive();
                  setStep(1);
                  setStaging(null);
                  setReport(null);
                  setDecisionHistory([]);
                  setSpec(null);
                }}
              >
                Choose another file
              </Button>
            )}
          </div>

          {/* Blocking & confirmed user decisions */}
          {decisionHistory.length > 0 && (
            <section
              aria-label="Required import confirmations"
              data-testid="blocking-decisions-panel"
              className={`space-y-3 rounded-xl border p-4 ${
                report.needsDecision.length > 0 ? 'border-warning/50 bg-warning/10' : 'border-border bg-card'
              }`}
            >
              <div className="flex items-center justify-between gap-2 font-medium text-sm">
                <div className="flex items-center gap-2">
                  {report.needsDecision.length > 0 ? (
                    <AlertTriangle aria-hidden className="size-4 text-warning" />
                  ) : (
                    <Check aria-hidden className="size-4 text-primary" />
                  )}
                  <span>
                    {report.needsDecision.length > 0
                      ? `Action needed before importing (${report.needsDecision.length})`
                      : `Confirmations applied (${decisionHistory.length})`}
                  </span>
                </div>
              </div>
              {decisionHistory.map((dec) => {
                const selectedVal = overrides.decisions?.[dec.id];
                const isPending = report.needsDecision.some((pending) => pending.id === dec.id);
                return (
                  <fieldset
                    key={dec.id}
                    data-testid={`decision-${dec.id}`}
                    className="space-y-2 rounded-lg border bg-background p-3"
                  >
                    <legend className="px-1 text-sm font-medium">
                      <span>{dec.prompt}</span>{' '}
                      <Badge variant={isPending ? 'warning' : 'success'} className="ml-1.5 align-middle">
                        {isPending ? 'Action required' : 'Confirmed'}
                      </Badge>
                    </legend>
                    <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap">
                      {dec.options.map((opt) => {
                        const checked = selectedVal === opt.value;
                        return (
                          <label
                            key={opt.value}
                            className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-sm transition-colors ${
                              checked ? 'border-primary bg-primary/10 font-medium' : 'border-input hover:bg-muted/50'
                            }`}
                          >
                            <input
                              type="radio"
                              name={`dec-${dec.id}`}
                              value={opt.value}
                              checked={checked}
                              onChange={() => updateDecision(dec.id, opt.value)}
                              className="accent-primary"
                            />
                            <span>{opt.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                );
              })}
            </section>
          )}

          {/* Non-blocking warnings */}
          {report.warnings.length > 0 && (
            <section aria-label="Import notices" className="space-y-2">
              {report.warnings.map((w) => (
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
                  <p>{w.message}</p>
                </div>
              ))}
            </section>
          )}

          {/* Dialect / Sheet / Name settings */}
          <div className="grid grid-cols-1 gap-4 rounded-xl border bg-card p-4 sm:grid-cols-2 lg:grid-cols-3">
            <div className="space-y-1">
              <label htmlFor="dm-dataset-name" className="text-xs font-medium text-muted-foreground">
                Dataset name
              </label>
              <Input
                id="dm-dataset-name"
                data-testid="dataset-name-input"
                value={spec.datasetName}
                onChange={(e) => setSpec((prev) => (prev ? { ...prev, datasetName: e.target.value } : prev))}
              />
            </div>

            {isExcel && report.sheets && (
              <>
                <div className="space-y-1">
                  <label htmlFor="dm-sheet-select" className="text-xs font-medium text-muted-foreground">
                    Worksheet (one table per import)
                  </label>
                  <Select
                    id="dm-sheet-select"
                    data-testid="sheet-select"
                    value={overrides.sheet ?? report.selectedSheet ?? ''}
                    onChange={(e) => {
                      const nextSheet = e.target.value;
                      const { regionId: _ignoredRegionId, ...restOverrides } = overrides;
                      void applyOverrides({
                        ...restOverrides,
                        sheet: nextSheet,
                        decisions: { ...(overrides.decisions ?? {}), sheet_selection: nextSheet },
                      });
                    }}
                  >
                    {report.sheets.map((s) => (
                      <option key={s.name} value={s.name} disabled={s.regions.length === 0}>
                        {s.name}
                        {s.hidden ? ' (hidden)' : ''}
                        {s.regions.length === 0 ? ' (empty)' : ` (~${s.rowCountEstimate} rows)`}
                      </option>
                    ))}
                  </Select>
                </div>

                {currentSheetMeta && currentSheetMeta.regions.length > 1 && (
                  <div className="space-y-1">
                    <label htmlFor="dm-region-select" className="text-xs font-medium text-muted-foreground">
                      Table region
                    </label>
                    <Select
                      id="dm-region-select"
                      value={overrides.regionId ?? report.selectedRegionId ?? ''}
                      onChange={(e) => void applyOverrides({ ...overrides, regionId: e.target.value })}
                    >
                      {currentSheetMeta.regions.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.ref} (~{r.estimatedDataRows} rows)
                        </option>
                      ))}
                    </Select>
                  </div>
                )}

                <div className="space-y-1">
                  <label htmlFor="dm-merged-policy" className="text-xs font-medium text-muted-foreground">
                    Merged cells below header
                  </label>
                  <Select
                    id="dm-merged-policy"
                    value={spec.mergedDataPolicy}
                    onChange={(e) => {
                      const val = e.target.value as 'keep-top-left' | 'repeat';
                      void applyOverrides({
                        ...overrides,
                        mergedDataPolicy: val,
                        decisions: {
                          ...(overrides.decisions ?? {}),
                          [`merged_data_cells:${report.selectedSheet ?? ''}`]: val,
                        },
                      });
                    }}
                  >
                    <option value="keep-top-left">Keep top-left value (others null)</option>
                    <option value="repeat">Repeat merged value into every cell</option>
                  </Select>
                </div>
              </>
            )}

            {!isExcel && report.dialect && (
              <>
                <div className="space-y-1">
                  <label htmlFor="dm-encoding-select" className="text-xs font-medium text-muted-foreground">
                    Encoding
                  </label>
                  <Select
                    id="dm-encoding-select"
                    data-testid="encoding-select"
                    value={overrides.encoding ?? report.encoding ?? 'utf-8'}
                    onChange={(e) => {
                      const enc = e.target.value as TextEncoding;
                      void applyOverrides({
                        ...overrides,
                        encoding: enc,
                        decisions: { ...(overrides.decisions ?? {}), encoding: enc },
                      });
                    }}
                  >
                    {ENCODINGS.map((enc) => (
                      <option key={enc.value} value={enc.value}>
                        {enc.label}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="dm-delimiter-select" className="text-xs font-medium text-muted-foreground">
                    Delimiter
                  </label>
                  <Select
                    id="dm-delimiter-select"
                    data-testid="delimiter-select"
                    value={overrides.delimiter ?? report.dialect.delimiter}
                    onChange={(e) => {
                      const delim = e.target.value;
                      void applyOverrides({
                        ...overrides,
                        delimiter: delim,
                        decisions: { ...(overrides.decisions ?? {}), delimiter: delim },
                      });
                    }}
                  >
                    {DELIMITERS.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </Select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="dm-has-header-select" className="text-xs font-medium text-muted-foreground">
                    Header row
                  </label>
                  <Select
                    id="dm-has-header-select"
                    data-testid="header-mode-select"
                    value={report.dialect.hasHeader ? 'has_header' : 'no_header'}
                    onChange={(e) => {
                      const hasHeader = e.target.value === 'has_header';
                      void applyOverrides({
                        ...overrides,
                        hasHeader,
                        decisions: { ...(overrides.decisions ?? {}), header_row: e.target.value },
                      });
                    }}
                  >
                    <option value="has_header">First row contains headers</option>
                    <option value="no_header">No header row (generate names)</option>
                  </Select>
                </div>

                <div className="space-y-1">
                  <label htmlFor="dm-header-row-input" className="text-xs font-medium text-muted-foreground">
                    Start / header row (1-based)
                  </label>
                  <Input
                    id="dm-header-row-input"
                    type="number"
                    min={1}
                    value={(overrides.headerRowIndex ?? report.dialect.headerRowIndex) + 1}
                    onChange={(e) => {
                      const n = Math.max(1, Number(e.target.value) || 1);
                      void applyOverrides({ ...overrides, headerRowIndex: n - 1 });
                    }}
                  />
                </div>
              </>
            )}

            <div className="space-y-1">
              <label htmlFor="dm-null-tokens" className="text-xs font-medium text-muted-foreground">
                Null tokens (comma-separated)
              </label>
              <Input
                id="dm-null-tokens"
                value={nullTokensDraft}
                disabled={!spec.applyNullTokens}
                onChange={(e) => setNullTokensDraft(e.target.value)}
              />
              <label className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
                <input
                  type="checkbox"
                  checked={spec.applyNullTokens}
                  onChange={(e) => setSpec((prev) => (prev ? { ...prev, applyNullTokens: e.target.checked } : prev))}
                />
                <span>Convert matching null tokens to SQL NULL</span>
              </label>
            </div>
          </div>

          {/* Column schema editor */}
          <section className="space-y-2" aria-label="Detected columns">
            <h2 className="font-medium text-base">Columns ({spec.columns.length})</h2>
            <div className="overflow-x-auto rounded-xl border bg-background">
              <table className="w-full text-left text-sm">
                <thead className="border-b bg-muted/60 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2 font-medium">#</th>
                    <th className="px-3 py-2 font-medium">Column name & original header</th>
                    <th className="px-3 py-2 font-medium">Type</th>
                    <th className="px-3 py-2 font-medium">Parse rules</th>
                    <th className="px-3 py-2 font-medium">Semantic role</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {spec.columns.map((col, idx) => (
                    <tr key={`col-${col.sourceIndex}-${col.originalHeader}`}>
                      <td className="px-3 py-2 font-mono text-xs text-muted-foreground tabular-nums">{idx + 1}</td>
                      <td className="min-w-[180px] px-3 py-2">
                        <Input
                          aria-label={`Column ${idx + 1} name`}
                          value={col.name}
                          onChange={(e) => updateColumn(idx, { name: e.target.value })}
                          className="h-7 text-xs"
                        />
                        {col.originalHeader !== col.name && (
                          <p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
                            Original: {col.originalHeader || '(blank)'}
                          </p>
                        )}
                      </td>
                      <td className="min-w-[125px] px-3 py-2">
                        <Select
                          aria-label={`Column ${col.name} type`}
                          value={col.type}
                          onChange={(e) => {
                            const nextType = e.target.value as ColumnType;
                            updateColumn(idx, {
                              type: nextType,
                              ...(nextType === 'decimal' && col.decimalScale === undefined ? { decimalScale: 2 } : {}),
                            });
                          }}
                          className="h-7 text-xs"
                        >
                          {COLUMN_TYPES.map((t) => (
                            <option key={t.value} value={t.value}>
                              {t.label}
                            </option>
                          ))}
                        </Select>
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-muted-foreground">
                        {col.type === 'decimal' || col.type === 'integer'
                          ? `${col.parse.decimalSeparator} dec${col.parse.currencySymbol ? ` · ${col.parse.currencySymbol}` : ''}${col.parse.isPercent ? ' · %' : ''}`
                          : col.type === 'date' || col.type === 'datetime'
                            ? (col.parse.dateFormat ?? 'ISO auto')
                            : 'Raw text'}
                      </td>
                      <td className="px-3 py-2">
                        <Badge variant="outline">{col.role}</Badge>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          {/* Raw sample preview */}
          <section className="space-y-2" aria-label="Sample preview">
            <h2 className="font-medium text-base">Preview sample ({report.previewRows.length} rows)</h2>
            <div className="max-h-72 overflow-auto rounded-xl border bg-background">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 border-b bg-muted/90 font-medium">
                  <tr>
                    {spec.columns.map((c) => (
                      <th
                        key={`preview-h-${c.sourceIndex}-${c.originalHeader}`}
                        className="whitespace-nowrap px-3 py-2"
                      >
                        {c.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y font-mono tabular-nums">
                  {(() => {
                    const seenCounts = new Map<string, number>();
                    return report.previewRows.map((row) => {
                      const sig = row.map((v) => v ?? '\\N').join('\u001f');
                      const seen = (seenCounts.get(sig) ?? 0) + 1;
                      seenCounts.set(sig, seen);
                      const rowKey = `${sig}#${seen}`;
                      return (
                        <tr key={rowKey} className="hover:bg-muted/35">
                          {spec.columns.map((col, cIdx) => {
                            const cell = row[col.sourceIndex] ?? row[cIdx] ?? null;
                            const numeric = col.type === 'integer' || col.type === 'decimal';
                            return (
                              <td
                                key={`${rowKey}-c${col.sourceIndex}-${col.name}`}
                                className={`max-w-[240px] truncate px-3 py-1.5 ${numeric ? 'text-right' : ''}`}
                              >
                                {cell === null ? (
                                  <span className="rounded bg-muted px-1 py-0.5 text-[10px] italic text-muted-foreground">
                                    NULL
                                  </span>
                                ) : (
                                  cell
                                )}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    });
                  })()}
                </tbody>
              </table>
            </div>
          </section>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-4">
            <p className="text-sm text-muted-foreground">
              {report.needsDecision.length > 0
                ? 'Resolve all required confirmations above before continuing.'
                : redetecting
                  ? 'Updating detection preview...'
                  : 'Ready to review and import.'}
            </p>
            <Button
              disabled={report.needsDecision.length > 0 || redetecting || !spec.datasetName.trim()}
              onClick={() => setStep(3)}
              data-testid="wizard-continue-step-3"
            >
              Continue to confirm
            </Button>
          </div>
        </div>
      )}

      {/* STEP 3: Confirm & import */}
      {step === 3 && report && spec && staging && (
        <div className="space-y-5" data-testid="import-step-3">
          <div className="space-y-3 rounded-xl border bg-card p-5">
            <h2 className="font-semibold text-base">Confirm local import</h2>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <div>
                <dt className="text-muted-foreground">Dataset name</dt>
                <dd className="font-medium">{spec.datasetName}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Source file</dt>
                <dd className="font-mono text-xs">{staging.fileName}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Format & scope</dt>
                <dd>
                  {report.detectedFormat.toUpperCase()}
                  {spec.sheet ? ` · Sheet "${spec.sheet}"` : ''}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground">Estimated dimensions</dt>
                <dd className="tabular-nums">
                  ~{report.estimatedRowCount.toLocaleString('en-US')} rows × {spec.columns.length} columns
                </dd>
              </div>
            </dl>
          </div>

          {report.tier === 'large' && (
            <section
              aria-label="Large file confirmation"
              className="space-y-2 rounded-xl border border-warning/50 bg-warning/10 p-4 text-sm"
            >
              <p className="font-medium">Large-tier import confirmation</p>
              <p>
                This file falls in DataMind’s large tier. Staging, Parquet compression, and SHA-256 verification may
                take longer and use additional browser memory.
              </p>
              {isLowRam && (
                <p className="font-medium text-warning">
                  Your browser reports less than 8 GB of memory; close heavy tabs if importing approaches 400 MB.
                </p>
              )}
              <label className="flex items-center gap-2 font-medium">
                <input
                  type="checkbox"
                  checked={largeConfirmed}
                  onChange={(e) => setLargeConfirmed(e.target.checked)}
                  data-testid="confirm-large-checkbox"
                />
                <span>Proceed with importing this large file locally</span>
              </label>
            </section>
          )}

          {importing && (
            <div className="space-y-2 rounded-xl border bg-card p-4" data-testid="import-executing">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-medium">{importProgressText || 'Importing...'}</span>
                <Button size="sm" variant="outline" onClick={handleCancelActive}>
                  Cancel import
                </Button>
              </div>
              <Progress label="Executing local import" />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <Button variant="outline" disabled={importing} onClick={() => setStep(2)}>
              Back to configure
            </Button>
            <Button
              data-testid="confirm-import-button"
              disabled={
                importing ||
                engineState.status !== 'ready' ||
                lockState === 'held-elsewhere' ||
                (report.tier === 'large' && !largeConfirmed)
              }
              onClick={() => void handleRunImport()}
            >
              {engineState.status !== 'ready'
                ? 'Waiting for DuckDB engine...'
                : importing
                  ? 'Importing...'
                  : 'Import dataset'}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
