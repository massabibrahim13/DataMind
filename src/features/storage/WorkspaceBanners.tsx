import { AlertTriangle, Info, ShieldAlert, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/ui/button';
import { useWorkspace } from './workspace';

export function WorkspaceBanners() {
  const { lockState, interruptedCount, dismissInterruptedNotice, persistedState, datasetsCount, requestPersistence } =
    useWorkspace();
  const [evictionPromptDismissed, setEvictionPromptDismissed] = useState(false);

  const showEvictionPrompt = !evictionPromptDismissed && datasetsCount > 0 && persistedState === 'best-effort';

  if (lockState !== 'held-elsewhere' && interruptedCount === 0 && !showEvictionPrompt) {
    return null;
  }

  return (
    <div className="mb-4 flex flex-col gap-2" data-testid="workspace-banners">
      {lockState === 'held-elsewhere' && (
        <div
          role="status"
          data-testid="writer-lock-banner"
          className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-sm text-foreground"
        >
          <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <p className="min-w-0 flex-1">
            Read-only tab: another DataMind tab currently holds the workspace write lock. Close the other tab to import
            or delete datasets safely.
          </p>
        </div>
      )}

      {interruptedCount > 0 && (
        <div
          role="status"
          data-testid="interrupted-recovery-banner"
          className="flex items-start gap-2.5 rounded-lg border border-info/40 bg-info/10 px-3.5 py-2.5 text-sm text-foreground"
        >
          <Info aria-hidden className="mt-0.5 size-4 shrink-0 text-info" />
          <p className="min-w-0 flex-1">
            Recovered from an incomplete import: {interruptedCount} interrupted job{interruptedCount === 1 ? '' : 's'}{' '}
            marked in history and temporary staging files swept clean.
          </p>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Dismiss recovery notice"
            onClick={dismissInterruptedNotice}
          >
            <X aria-hidden />
          </Button>
        </div>
      )}

      {showEvictionPrompt && (
        <div
          role="status"
          data-testid="eviction-risk-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-sm text-foreground"
        >
          <div className="flex min-w-0 items-start gap-2.5">
            <ShieldAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
            <p className="min-w-0">
              Your browser marks this local storage as best-effort and may clear it under disk pressure. Ask the browser
              to persist DataMind storage.
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                void requestPersistence();
              }}
            >
              Protect storage
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Dismiss persistence reminder"
              onClick={() => setEvictionPromptDismissed(true)}
            >
              <X aria-hidden />
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
