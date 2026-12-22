import { createFileRoute, Link } from '@tanstack/react-router';
import { type ReactNode, useEffect, useState } from 'react';
import { useEngineState } from '@/app/engine';
import { PageHeader, Panel } from '@/app/page';
import { SECTIONS } from '@/app/sections';
import { STAGE_LABEL } from '@/engine/duckdb/stages';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-0.5 py-1.5 sm:grid-cols-[164px_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words">{children}</dd>
    </div>
  );
}

type PersistedState = 'checking' | 'granted' | 'best-effort' | 'unavailable';

function useStorageReadiness() {
  const [persisted, setPersisted] = useState<PersistedState>('checking');
  const hasOpfs =
    typeof navigator !== 'undefined' && 'storage' in navigator && typeof navigator.storage.getDirectory === 'function';
  const hasIndexedDb = typeof globalThis !== 'undefined' && 'indexedDB' in globalThis;
  const hasWebGpuApi = typeof navigator !== 'undefined' && 'gpu' in navigator && Boolean(navigator.gpu);

  useEffect(() => {
    let active = true;
    const api = typeof navigator !== 'undefined' ? navigator.storage : undefined;
    if (!api || typeof api.persisted !== 'function') {
      setPersisted('unavailable');
      return;
    }
    api
      .persisted()
      .then((granted) => {
        if (active) setPersisted(granted ? 'granted' : 'best-effort');
      })
      .catch(() => {
        if (active) setPersisted('unavailable');
      });
    return () => {
      active = false;
    };
  }, []);

  return { hasOpfs, hasIndexedDb, hasWebGpuApi, persisted };
}

function Overview() {
  const engine = useEngineState();
  const readiness = useStorageReadiness();
  const sections = SECTIONS.filter((s) => s.path !== '/');

  return (
    <div className="max-w-5xl">
      <PageHeader
        title="Overview"
        context="DataMind is in early development. Importing and analysing files arrives in a later version."
      />

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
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
            <Row label="File storage (OPFS)">{readiness.hasOpfs ? 'Supported' : 'Unavailable'}</Row>
            <Row label="Metadata (IndexedDB)">{readiness.hasIndexedDb ? 'Supported' : 'Unavailable'}</Row>
            <Row label="Persistent storage">
              {readiness.persisted === 'checking' && 'Checking'}
              {readiness.persisted === 'granted' && 'Granted'}
              {readiness.persisted === 'best-effort' && 'Best-effort (not granted by browser)'}
              {readiness.persisted === 'unavailable' && 'Unavailable'}
            </Row>
            <Row label="WebGPU API">
              {readiness.hasWebGpuApi ? 'Available for optional on-device AI' : 'Unavailable'}
            </Row>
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

export const Route = createFileRoute('/')({ component: Overview });
