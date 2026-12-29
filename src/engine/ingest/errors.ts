// Typed ingestion and storage error codes with plain-English explanations and next steps (UI_UX_SPEC §6, §10).

export const INGEST_ERROR_CODES = [
  'EMPTY_FILE',
  'UNSUPPORTED_FORMAT',
  'PASSWORD_PROTECTED',
  'CORRUPT_FILE',
  'ZIP_BOMB',
  'OVER_LIMIT',
  'EMBEDDED_NUL',
  'NO_DATA_FOUND',
  'UNRESOLVED_DECISION',
  'QUOTA_EXCEEDED',
  'CANCELLED',
  'ENGINE_FAILED',
] as const;

export type IngestErrorCode = (typeof INGEST_ERROR_CODES)[number];

export interface IngestErrorDetails {
  readonly code: IngestErrorCode;
  readonly title: string;
  readonly explanation: string;
  readonly nextStep: string;
  readonly technicalDetails?: string;
}

export class IngestError extends Error {
  readonly code: IngestErrorCode;
  readonly title: string;
  readonly explanation: string;
  readonly nextStep: string;
  readonly technicalDetails: string | undefined;

  constructor(details: IngestErrorDetails, options?: { cause?: unknown }) {
    super(`${details.title}: ${details.explanation}`, options);
    this.name = 'IngestError';
    this.code = details.code;
    this.title = details.title;
    this.explanation = details.explanation;
    this.nextStep = details.nextStep;
    this.technicalDetails = details.technicalDetails;
  }

  toJSON(): IngestErrorDetails {
    return {
      code: this.code,
      title: this.title,
      explanation: this.explanation,
      nextStep: this.nextStep,
      ...(this.technicalDetails !== undefined ? { technicalDetails: this.technicalDetails } : {}),
    };
  }
}

export function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof IngestError && error.code === 'QUOTA_EXCEEDED') return true;
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown };
  if (err.name === 'QuotaExceededError') return true;
  if (err.code === 22 || err.code === 1014) return true;
  if (typeof err.message === 'string' && /quota/i.test(err.message)) return true;
  return false;
}

export function createQuotaExceededError(cause?: unknown): IngestError {
  return new IngestError(
    {
      code: 'QUOTA_EXCEEDED',
      title: 'Browser storage is full',
      explanation:
        'This browser does not have enough storage space left to save the file or dataset. Your existing datasets were kept untouched.',
      nextStep: 'Remove unused datasets from the Data Library or free disk space, then try the import again.',
      ...(cause !== undefined ? { technicalDetails: cause instanceof Error ? cause.message : String(cause) } : {}),
    },
    cause !== undefined ? { cause } : undefined,
  );
}
