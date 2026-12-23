import { Link } from '@tanstack/react-router';
import { cn } from 'cn';
import { HardDrive, ShieldAlert, ShieldCheck } from 'lucide-react';
import { formatBytes, useWorkspace } from './workspace';

export function StorageFooter({
  collapsed,
  onNavigate,
}: {
  readonly collapsed: boolean;
  readonly onNavigate?: () => void;
}) {
  const { ready, datasetsCount, usage, persistedState, requestPersistence } = useWorkspace();
  const isProtected = persistedState === 'granted';
  const summaryLabel = `Local storage: ${formatBytes(usage.totalBytes)} across ${datasetsCount} dataset${datasetsCount === 1 ? '' : 's'}`;

  if (collapsed) {
    return (
      <Link
        to="/library"
        {...(onNavigate ? { onClick: onNavigate } : {})}
        title={summaryLabel}
        aria-label={summaryLabel}
        data-testid="storage-footer"
        className="flex h-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-sidebar-accent/60 hover:text-sidebar-foreground focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2"
      >
        <HardDrive aria-hidden className="size-4 shrink-0" />
      </Link>
    );
  }

  return (
    <div
      data-testid="storage-footer"
      className="mt-1 rounded-lg border border-sidebar-border bg-background/60 px-2.5 py-2 text-xs text-sidebar-foreground"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          <HardDrive aria-hidden className="size-3.5 text-muted-foreground" />
          Local storage
        </span>
        <span className="font-mono tabular-nums text-foreground" data-testid="storage-footer-bytes">
          {ready ? formatBytes(usage.totalBytes) : '...'}
        </span>
      </div>

      <div className="mt-1 flex items-center justify-between gap-2 text-muted-foreground">
        <span>
          {datasetsCount} dataset{datasetsCount === 1 ? '' : 's'}
        </span>
        {persistedState !== 'unavailable' && (
          <span
            className={cn('inline-flex items-center gap-1', isProtected ? 'text-success' : 'text-warning')}
            data-testid="storage-persistence-status"
          >
            {isProtected ? (
              <>
                <ShieldCheck aria-hidden className="size-3" />
                Protected
              </>
            ) : (
              <>
                <ShieldAlert aria-hidden className="size-3" />
                Best-effort
              </>
            )}
          </span>
        )}
      </div>

      {persistedState === 'best-effort' && (
        <button
          type="button"
          onClick={() => {
            void requestPersistence();
          }}
          className="mt-1.5 w-full rounded border border-input bg-background px-2 py-1 text-left text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-1"
        >
          Keep data safe (request persistence)
        </button>
      )}
    </div>
  );
}
