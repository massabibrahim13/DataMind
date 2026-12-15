import { createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { useEngineState } from '@/app/engine';
import { PageHeader, Panel } from '@/app/page';
import { STAGE_LABEL } from '@/engine/duckdb/stages';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[180px_1fr] gap-4 py-1.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

function Overview() {
  const engine = useEngineState();
  return (
    <>
      <PageHeader
        title="Overview"
        context="DataMind is in early development. Importing and analysing files arrives in a later version."
      />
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
                {engine.engineSource === 'service-worker'
                  ? 'Downloaded from jsDelivr and checked against its pinned SHA-256 hash, then kept in this browser'
                  : `Downloaded from jsDelivr without an integrity check, because ${engine.fallbackReason}`}
              </Row>
              <Row label="Parquet support">{engine.loadedExtensions.includes('parquet') ? 'Loaded' : 'Not loaded'}</Row>
              <Row label="Load time">
                <span className="tabular-nums">{(engine.totalMs / 1000).toFixed(1)} s</span>
              </Row>
            </>
          )}
        </dl>
      </Panel>
    </>
  );
}

export const Route = createFileRoute('/')({ component: Overview });
