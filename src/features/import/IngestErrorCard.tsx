import { CircleAlert } from 'lucide-react';
import { IngestError, type IngestErrorDetails } from '@/engine/ingest/errors';

export function IngestErrorCard({
  error,
  actionLabel,
  onAction,
}: {
  readonly error: IngestError | IngestErrorDetails | Error;
  readonly actionLabel?: string;
  readonly onAction?: () => void;
}) {
  const details: IngestErrorDetails =
    error instanceof IngestError
      ? error.toJSON()
      : 'title' in error && 'explanation' in error && 'nextStep' in error
        ? (error as IngestErrorDetails)
        : {
            code: 'ENGINE_FAILED',
            title: 'Import could not be completed',
            explanation: error.message || 'An unexpected error occurred.',
            nextStep: 'Check the file and try again.',
          };

  return (
    <div
      role="alert"
      data-testid="ingest-error-card"
      data-error-code={details.code}
      className="rounded-xl border border-destructive/40 bg-destructive/10 p-4 text-sm text-foreground"
    >
      <div className="flex items-start gap-2.5">
        <CircleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <p className="font-semibold text-base text-destructive">{details.title}</p>
          <p>{details.explanation}</p>
          <p className="text-muted-foreground">
            <span className="font-medium text-foreground">Next step:</span> {details.nextStep}
          </p>
          {details.technicalDetails && (
            <details className="pt-1 text-xs text-muted-foreground">
              <summary className="cursor-pointer font-medium text-foreground select-none">Technical details</summary>
              <pre className="mt-1.5 overflow-x-auto rounded border bg-background p-2 font-mono text-[11px]">
                {details.technicalDetails}
              </pre>
            </details>
          )}
          {actionLabel && onAction && (
            <div className="pt-2">
              <button
                type="button"
                onClick={onAction}
                className="rounded-lg border border-input bg-background px-3 py-1.5 text-sm font-medium transition-colors hover:bg-muted focus-visible:outline-2 focus-visible:outline-solid focus-visible:outline-ring focus-visible:outline-offset-2"
              >
                {actionLabel}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
