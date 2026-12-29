import { useVirtualizer } from '@tanstack/react-virtual';
import { cn } from 'cn';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { type EngineState, getLoadedEngine } from '@/app/engine';
import type { IngestDuckDb, IngestDuckDbConnection } from '@/engine/ingest/duckdb-types';
import { queryDatasetPage } from '@/engine/ingest/query';
import type { VersionColumnSchema, VersionRecord } from '@/engine/storage/db';

const PAGE_SIZE = 200;
const MAX_CACHED_PAGES = 10;

interface VirtualizedDataGridProps {
  readonly datasetId: string;
  readonly version: VersionRecord;
  readonly engineState: EngineState;
  readonly showProvenance: boolean;
  readonly paused?: boolean;
  readonly highlightRowId?: number | null;
}

function isNumericCol(col: VersionColumnSchema): boolean {
  return col.type === 'integer' || col.type === 'decimal' || col.type === 'double';
}

function colWidthPx(col: VersionColumnSchema): number {
  if (col.name === '_dm_row_id') return 104;
  if (col.name === '_dm_src_ref') return 124;
  if (isNumericCol(col) || col.type === 'boolean') return 132;
  if (col.type === 'date' || col.type === 'datetime') return 168;
  return 184;
}

export function VirtualizedDataGrid({
  datasetId,
  version,
  engineState,
  showProvenance,
  paused = false,
  highlightRowId = null,
}: VirtualizedDataGridProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const [pages, setPages] = useState<Map<number, readonly Record<string, string | null>[]>>(() => new Map());
  const inFlightPages = useRef<Set<number>>(new Set());
  const [queryError, setQueryError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const visibleColumns = useMemo(
    () =>
      showProvenance
        ? version.schema
        : version.schema.filter((c) => c.name !== '_dm_row_id' && c.name !== '_dm_src_ref'),
    [version.schema, showProvenance],
  );

  const totalWidth = useMemo(() => visibleColumns.reduce((sum, col) => sum + colWidthPx(col), 0), [visibleColumns]);

  const versionKey = `${datasetId}:${version.id}`;
  useEffect(() => {
    void versionKey;
    inFlightPages.current.clear();
    setPages(new Map());
    setQueryError(null);
  }, [versionKey]);

  const loadPage = useCallback(
    async (pageIdx: number) => {
      const loaded = getLoadedEngine();
      if (paused || engineState.status !== 'ready' || !loaded) return;
      if (pageIdx < 0 || pageIdx * PAGE_SIZE >= version.rowCount) return;
      if (inFlightPages.current.has(pageIdx)) return;

      inFlightPages.current.add(pageIdx);
      try {
        const res = await queryDatasetPage({
          engine: {
            db: loaded.db as unknown as IngestDuckDb,
            conn: loaded.conn as unknown as IngestDuckDbConnection,
          },
          datasetId,
          version,
          offset: pageIdx * PAGE_SIZE,
          limit: PAGE_SIZE,
        });
        if (!mountedRef.current) return;
        setPages((prev) => {
          const next = new Map(prev);
          next.set(pageIdx, res.rows);
          if (next.size > MAX_CACHED_PAGES) {
            const oldestKey = next.keys().next().value;
            if (oldestKey !== undefined) next.delete(oldestKey);
          }
          return next;
        });
        setQueryError(null);
      } catch (err) {
        if (!mountedRef.current) return;
        setQueryError(err instanceof Error ? err.message : String(err));
      } finally {
        inFlightPages.current.delete(pageIdx);
      }
    },
    [datasetId, version, engineState, paused],
  );

  const rowVirtualizer = useVirtualizer({
    count: version.rowCount,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 34,
    overscan: 14,
  });

  const virtualItems = rowVirtualizer.getVirtualItems();

  useEffect(() => {
    if (highlightRowId === null || highlightRowId < 1 || version.rowCount === 0) return;
    const targetIdx = Math.max(0, Math.min(version.rowCount - 1, highlightRowId - 1));
    rowVirtualizer.scrollToIndex(targetIdx, { align: 'center' });
    const targetPage = Math.floor(targetIdx / PAGE_SIZE);
    if (!pages.has(targetPage)) void loadPage(targetPage);
  }, [highlightRowId, version.rowCount, rowVirtualizer, pages, loadPage]);

  useEffect(() => {
    if (paused || engineState.status !== 'ready' || version.rowCount === 0) return;
    if (virtualItems.length === 0) {
      if (!pages.has(0)) void loadPage(0);
      return;
    }
    const first = virtualItems[0]?.index ?? 0;
    const last = virtualItems[virtualItems.length - 1]?.index ?? 0;
    const firstPage = Math.floor(first / PAGE_SIZE);
    const lastPage = Math.floor(last / PAGE_SIZE);
    for (let p = firstPage; p <= lastPage; p++) {
      if (!pages.has(p)) void loadPage(p);
    }
  }, [virtualItems, engineState.status, version.rowCount, pages, loadPage, paused]);

  if (engineState.status === 'loading') {
    return (
      <div className="rounded-xl border border-dashed p-6 text-sm text-muted-foreground">
        Waiting for the local DuckDB analysis engine to finish loading...
      </div>
    );
  }

  if (engineState.status === 'failed') {
    return (
      <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
        Cannot read Parquet data because the analysis engine failed to start: {engineState.message}
      </div>
    );
  }

  if (queryError) {
    return (
      <div role="alert" className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm">
        Failed to query dataset rows: {queryError}
      </div>
    );
  }

  const paddingTop = virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0;
  const paddingBottom =
    virtualItems.length > 0
      ? Math.max(0, rowVirtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]?.end ?? 0))
      : 0;

  return (
    <div className="space-y-2">
      <section
        ref={scrollRef}
        aria-label="Dataset preview grid"
        data-testid="dataset-data-grid"
        className="h-[460px] w-full overflow-auto rounded-xl border bg-background"
      >
        <table
          aria-rowcount={version.rowCount + 1}
          style={{ width: `${Math.max(totalWidth, 400)}px` }}
          className="table-fixed border-collapse text-left text-xs"
        >
          <thead className="sticky top-0 z-10 border-b bg-muted/95 font-medium text-foreground backdrop-blur-xs">
            <tr>
              {visibleColumns.map((col) => (
                <th
                  key={col.name}
                  scope="col"
                  style={{ width: `${colWidthPx(col)}px` }}
                  className={cn(
                    'truncate border-r px-2.5 py-2 font-medium last:border-r-0',
                    isNumericCol(col) && 'text-right',
                    (col.name === '_dm_row_id' || col.name === '_dm_src_ref') && 'text-muted-foreground',
                  )}
                  title={`${col.name} (${col.type})`}
                >
                  {col.name}
                </th>
              ))}
            </tr>
          </thead>

          <tbody>
            {paddingTop > 0 && (
              <tr>
                <td colSpan={visibleColumns.length} style={{ height: `${paddingTop}px` }} className="p-0" />
              </tr>
            )}

            {virtualItems.map((virtualRow) => {
              const pageIdx = Math.floor(virtualRow.index / PAGE_SIZE);
              const rowInPage = virtualRow.index % PAGE_SIZE;
              const row = pages.get(pageIdx)?.[rowInPage];
              const isHighlighted =
                highlightRowId !== null &&
                (row?._dm_row_id !== undefined
                  ? Number(row._dm_row_id) === highlightRowId
                  : virtualRow.index === highlightRowId - 1);

              return (
                <tr
                  key={virtualRow.key}
                  aria-rowindex={virtualRow.index + 2}
                  data-index={virtualRow.index}
                  data-highlighted={isHighlighted ? 'true' : undefined}
                  style={{ height: `${virtualRow.size}px` }}
                  className={cn('border-b transition-colors hover:bg-muted/35', isHighlighted && 'bg-primary/15')}
                >
                  {visibleColumns.map((col) => {
                    const cellVal = row?.[col.name];
                    const numeric = isNumericCol(col);
                    return (
                      <td
                        key={col.name}
                        className={cn(
                          'truncate border-r px-2.5 py-1.5 align-middle last:border-r-0',
                          numeric && 'text-right font-mono tabular-nums',
                          !numeric && (col.type === 'date' || col.type === 'datetime') && 'font-mono tabular-nums',
                          (col.name === '_dm_row_id' || col.name === '_dm_src_ref') &&
                            'font-mono text-muted-foreground tabular-nums',
                        )}
                        title={cellVal ?? undefined}
                      >
                        {row === undefined ? (
                          <span className="text-muted-foreground/60">...</span>
                        ) : cellVal === null || cellVal === undefined ? (
                          <span className="rounded bg-muted px-1 py-0.5 font-mono text-[10px] italic text-muted-foreground">
                            NULL
                          </span>
                        ) : (
                          cellVal
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}

            {paddingBottom > 0 && (
              <tr>
                <td colSpan={visibleColumns.length} style={{ height: `${paddingBottom}px` }} className="p-0" />
              </tr>
            )}
          </tbody>
        </table>
      </section>

      <p className="text-xs text-muted-foreground tabular-nums">
        Showing {version.rowCount.toLocaleString('en-US')} row{version.rowCount === 1 ? '' : 's'} (virtualized; paged
        200 rows at a time from local OPFS Parquet).
      </p>
    </div>
  );
}
