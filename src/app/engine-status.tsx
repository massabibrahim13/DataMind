import { CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import { STAGE_LABEL } from '@/engine/duckdb/stages';
import { Button } from '@/ui/button';
import { startEngine, useEngineState } from './engine';

/** The shell's engine indicator (ROADMAP M0 Part B): loading, ready with the DuckDB version, or failed with a reason. */
export function EngineStatus() {
  const engine = useEngineState();
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="engine-status"
      data-engine-state={engine.status}
      data-engine-version={engine.status === 'ready' ? engine.duckdbVersion : undefined}
      data-engine-extensions={engine.status === 'ready' ? engine.loadedExtensions.join(',') : undefined}
      data-engine-source={engine.status === 'ready' ? engine.engineSource : undefined}
      className="flex min-w-0 items-center gap-1.5 text-xs sm:gap-2 sm:text-sm"
    >
      {engine.status === 'loading' && (
        <>
          <LoaderCircle aria-hidden className="size-4 shrink-0 animate-spin text-muted-foreground" />
          <span className="truncate">
            Analysis engine: loading
            {engine.stage && <span className="text-muted-foreground"> · {STAGE_LABEL[engine.stage]}</span>}
          </span>
        </>
      )}
      {engine.status === 'ready' && (
        <>
          <CircleCheck aria-hidden className="size-4 shrink-0 text-success" />
          <span className="truncate">Analysis engine: ready (DuckDB {engine.duckdbVersion})</span>
        </>
      )}
      {engine.status === 'failed' && (
        <>
          <CircleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
          <span className="truncate" title={engine.message}>
            Analysis engine: failed · {engine.message}
          </span>
          <Button size="sm" variant="outline" onClick={startEngine}>
            Retry
          </Button>
        </>
      )}
    </div>
  );
}
