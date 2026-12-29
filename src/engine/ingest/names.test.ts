import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { normalizeColumnNames, suggestDatasetName } from './names';

describe('column name normalization', () => {
  it('preserves originalHeader, collapses whitespace, names blanks, and deduplicates case-insensitively', () => {
    const res = normalizeColumnNames(['  Total   Sales  ', '', 'Amount', 'amount', 'Amount_2', 'amount']);
    expect(res).toEqual([
      { originalHeader: '  Total   Sales  ', name: 'Total Sales' },
      { originalHeader: '', name: 'column_2' },
      { originalHeader: 'Amount', name: 'Amount' },
      { originalHeader: 'amount', name: 'amount_2' },
      { originalHeader: 'Amount_2', name: 'Amount_2_2' },
      { originalHeader: 'amount', name: 'amount_3' },
    ]);
  });

  it('always emits unique, non-empty names retaining originalHeader (property test)', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 30 }), { minLength: 1, maxLength: 25 }), (headers) => {
        const res = normalizeColumnNames(headers);
        expect(res).toHaveLength(headers.length);

        const seenLower = new Set<string>();
        for (let i = 0; i < headers.length; i++) {
          const item = res[i];
          if (!item) throw new Error('Expected normalized item');
          expect(item.originalHeader).toBe(headers[i]);
          expect(item.name.trim().length).toBeGreaterThan(0);
          expect(seenLower.has(item.name.toLowerCase())).toBe(false);
          seenLower.add(item.name.toLowerCase());
        }
      }),
    );
  });

  it('formats dataset names from filenames and optional sheets', () => {
    expect(suggestDatasetName('retail_sales_2025.csv')).toBe('retail sales 2025');
    expect(suggestDatasetName('financials-workbook.xlsx', 'FX Rates')).toBe('financials workbook - FX Rates');
  });
});
