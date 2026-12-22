import { describe, expect, it } from 'vitest';
import { createQuotaExceededError, IngestError, isQuotaExceededError } from './errors';

describe('IngestError and quota helpers', () => {
  it('detects QuotaExceededError across DOMException, legacy codes and IngestError', () => {
    expect(isQuotaExceededError(new DOMException('Storage full', 'QuotaExceededError'))).toBe(true);
    expect(isQuotaExceededError({ code: 22 })).toBe(true);
    expect(isQuotaExceededError({ code: 1014 })).toBe(true);
    expect(isQuotaExceededError(new Error('Quota exceeded while writing'))).toBe(true);
    expect(isQuotaExceededError(createQuotaExceededError())).toBe(true);
    expect(isQuotaExceededError(new Error('Network timeout'))).toBe(false);
    expect(isQuotaExceededError(null)).toBe(false);
  });

  it('serializes IngestError cleanly without em dashes', () => {
    const err = new IngestError({
      code: 'PASSWORD_PROTECTED',
      title: 'Workbook is password-protected',
      explanation: 'DataMind cannot read encrypted files.',
      nextStep: 'Remove the password in Excel and import again.',
      technicalDetails: 'Encrypted OLE2 header',
    });
    const json = err.toJSON();
    expect(json.code).toBe('PASSWORD_PROTECTED');
    expect(JSON.stringify(json)).not.toContain('\u2014');
  });
});
