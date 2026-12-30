// Lightweight SVG/CSS distribution and frequency visualizations for M2 profiling (approved Decision A).
// Zero ECharts dependency; every visual has accessible text summaries and a "View as table" alternative (NFR-A11Y-002).
import { useState } from 'react';
import type { HistogramBin, TopValueEntry } from '@/engine/profile/specs';
import { Button } from '@/ui/button';

export function CompletenessBar({ nullPct, label }: { readonly nullPct: number; readonly label?: string }) {
  const filledPct = Math.max(0, Math.min(100, 100 - nullPct));
  return (
    <div className="flex items-center gap-2">
      <div
        role="img"
        aria-label={label ?? `${filledPct.toFixed(1)}% non-null`}
        className="h-2 w-16 shrink-0 overflow-hidden rounded-full bg-muted"
      >
        <div className="h-full rounded-full bg-primary" style={{ width: `${filledPct.toFixed(1)}%` }} />
      </div>
      <span className="text-xs text-muted-foreground tabular-nums">{nullPct.toFixed(1)}% null</span>
    </div>
  );
}

function fmtEdge(n: number): string {
  if (!Number.isFinite(n)) return 'n/a';
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 10_000) return `${(n / 1_000).toFixed(1)}K`;
  return Number.isInteger(n) ? String(n) : n.toFixed(2);
}

export function MiniHistogramSvg({
  columnName,
  bins,
  binningMethod,
  isSampled,
}: {
  readonly columnName: string;
  readonly bins: readonly HistogramBin[];
  readonly binningMethod: string;
  readonly isSampled: boolean;
}) {
  const [asTable, setAsTable] = useState(false);

  if (bins.length === 0) {
    return <p className="text-xs text-muted-foreground">No non-null numeric values to chart.</p>;
  }

  const maxCount = Math.max(1, ...bins.map((b) => b.count));
  const width = 320;
  const height = 88;
  const gap = 2;
  const barWidth = Math.max(4, (width - gap * (bins.length - 1)) / bins.length);
  const firstLower = bins[0]?.lower ?? 0;
  const lastUpper = bins[bins.length - 1]?.upper ?? 0;
  const summaryText = `Histogram of ${columnName}: ${bins.length} bins from ${fmtEdge(firstLower)} to ${fmtEdge(lastUpper)}, peak bin ${maxCount.toLocaleString('en-US')} rows (${binningMethod}${isSampled ? ', sampled' : ''}).`;

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-xs text-foreground">
          Distribution ({bins.length} bin{bins.length === 1 ? '' : 's'}
          {isSampled ? ', sampled' : ''})
        </p>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          onClick={() => setAsTable((prev) => !prev)}
          data-testid={`hist-toggle-${columnName}`}
        >
          {asTable ? 'View as chart' : 'View as table'}
        </Button>
      </div>

      {asTable ? (
        <div className="overflow-x-auto rounded-lg border bg-background">
          <table className="w-full text-left text-xs">
            <thead className="border-b bg-muted/60 text-muted-foreground">
              <tr>
                <th className="px-2.5 py-1.5 font-medium">Range</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Rows</th>
                <th className="px-2.5 py-1.5 text-right font-medium">Share</th>
              </tr>
            </thead>
            <tbody className="divide-y font-mono tabular-nums">
              {bins.map((bin) => (
                <tr key={`${bin.lower}:${bin.upper}`}>
                  <td className="px-2.5 py-1">
                    [{fmtEdge(bin.lower)}, {fmtEdge(bin.upper)}
                    {bin.upperInclusive ? ']' : ')'}
                  </td>
                  <td className="px-2.5 py-1 text-right">{bin.count.toLocaleString('en-US')}</td>
                  <td className="px-2.5 py-1 text-right">{bin.pct.toFixed(1)}%</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="space-y-1">
          <svg
            role="img"
            aria-label={summaryText}
            viewBox={`0 0 ${width} ${height}`}
            className="h-24 w-full max-w-[360px] overflow-visible rounded-lg border bg-background p-2"
          >
            <title>{summaryText}</title>
            {bins.map((bin, idx) => {
              const barH = Math.max(bin.count > 0 ? 3 : 0, Math.round((bin.count / maxCount) * (height - 10)));
              const x = idx * (barWidth + gap);
              const y = height - barH;
              return (
                <rect
                  key={`${bin.lower}:${bin.upper}`}
                  x={x}
                  y={y}
                  width={barWidth}
                  height={barH}
                  rx={2}
                  className="fill-primary/85 hover:fill-primary"
                >
                  <title>
                    [{fmtEdge(bin.lower)}, {fmtEdge(bin.upper)}
                    {bin.upperInclusive ? ']' : ')'}: {bin.count.toLocaleString('en-US')} rows ({bin.pct.toFixed(1)}%)
                  </title>
                </rect>
              );
            })}
          </svg>
          <div className="flex max-w-[360px] justify-between font-mono text-[11px] text-muted-foreground tabular-nums">
            <span>{fmtEdge(firstLower)}</span>
            <span>{fmtEdge(lastUpper)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function TopValuesBars({
  columnName,
  topValues,
  otherCount,
  isSampled,
}: {
  readonly columnName: string;
  readonly topValues: readonly TopValueEntry[];
  readonly otherCount: number;
  readonly isSampled: boolean;
}) {
  if (topValues.length === 0) {
    return <p className="text-xs text-muted-foreground">No non-null values in this column.</p>;
  }

  const maxCount = Math.max(1, ...topValues.map((v) => v.count));

  return (
    <section className="space-y-2" aria-label={`Top values for ${columnName}`}>
      <p className="font-medium text-xs text-foreground">
        Most frequent values (top {topValues.length}
        {isSampled ? ', sampled' : ''})
      </p>
      <ul className="space-y-1.5">
        {topValues.map((entry) => {
          const widthPct = Math.max(2, (entry.count / maxCount) * 100);
          return (
            <li key={entry.value} className="space-y-0.5 text-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="max-w-[220px] truncate font-mono text-foreground" title={entry.value}>
                  {entry.value === '' ? '(empty string)' : entry.value}
                </span>
                <span className="shrink-0 font-mono text-muted-foreground tabular-nums">
                  {entry.count.toLocaleString('en-US')} ({entry.pct.toFixed(1)}%)
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div className="h-full rounded-full bg-primary/80" style={{ width: `${widthPct.toFixed(1)}%` }} />
              </div>
            </li>
          );
        })}
        {otherCount > 0 && (
          <li className="flex items-center justify-between gap-2 pt-1 text-xs text-muted-foreground">
            <span>Other values</span>
            <span className="font-mono tabular-nums">{otherCount.toLocaleString('en-US')}</span>
          </li>
        )}
      </ul>
    </section>
  );
}
