import { describe, expect, it } from 'vitest';
import { DetectionReportSchema, ImportSpecSchema, migrateImportSpec } from './specs';

const VALID_SHA = 'a'.repeat(64);

describe('DetectionReport and ImportSpec schemas', () => {
  it('accepts a valid v1 DetectionReport with blocking needsDecision items', () => {
    const parsed = DetectionReportSchema.parse({
      specVersion: 1,
      sourceId: 'src_1',
      fileName: 'sales.csv',
      byteSize: 1024,
      sha256: VALID_SHA,
      detectedFormat: 'csv',
      extensionFormat: 'csv',
      extensionMismatch: false,
      tier: 'comfortable',
      encoding: 'utf-8',
      encodingConfidence: 'high',
      bom: 'none',
      dialect: {
        delimiter: ';',
        delimiterConfidence: 'high',
        quote: '"',
        escape: '"',
        hasHeader: true,
        headerConfidence: 'high',
        headerRowIndex: 0,
        leadingSkipRows: 0,
        lineEnding: 'lf',
      },
      needsDecision: [
        {
          id: 'date-order:order_date',
          kind: 'date_order',
          column: 'order_date',
          prompt: 'Dates in order_date could be DD/MM/YYYY or MM/DD/YYYY.',
          options: [
            { value: '%d/%m/%Y', label: 'Day first (DD/MM/YYYY)' },
            { value: '%m/%d/%Y', label: 'Month first (MM/DD/YYYY)' },
          ],
          blocking: true,
        },
      ],
      warnings: [
        { code: 'AMBIGUOUS_DATE', severity: 'warning', message: 'Choose day/month order.', column: 'order_date' },
      ],
      proposedColumns: [
        {
          sourceIndex: 0,
          originalHeader: 'order_date',
          name: 'order_date',
          type: 'date',
          parse: {
            locale: 'en-GB',
            decimalSeparator: '.',
            thousandsSeparator: ',',
            negativeParentheses: false,
            isPercent: false,
            nullTokens: ['', 'NA'],
          },
          role: 'time',
          defaultAggregation: 'none',
        },
      ],
      previewRows: [['03/04/2026']],
      estimatedRowCount: 1,
      estimatedColumnCount: 1,
      srcRefKind: 'line',
    });

    expect(parsed.needsDecision).toHaveLength(1);
    expect(parsed.specVersion).toBe(1);
  });

  it('rejects an invalid sha256 or non-blocking decision', () => {
    expect(() =>
      DetectionReportSchema.parse({
        specVersion: 1,
        sourceId: 'src_1',
        fileName: 'sales.csv',
        byteSize: 10,
        sha256: 'not-a-sha',
        detectedFormat: 'csv',
        extensionMismatch: false,
        tier: 'comfortable',
        needsDecision: [],
        warnings: [],
        proposedColumns: [],
        previewRows: [],
        estimatedRowCount: 0,
        estimatedColumnCount: 0,
        srcRefKind: 'line',
      }),
    ).toThrow();
  });

  it('validates and migrates a v1 ImportSpec', () => {
    const raw = {
      specVersion: 1,
      id: 'spec_1',
      sourceId: 'src_1',
      datasetName: 'sales',
      format: 'csv',
      encoding: 'utf-8',
      headerRows: [0],
      columns: [
        {
          sourceIndex: 0,
          originalHeader: 'Revenue',
          name: 'Revenue',
          type: 'decimal',
          decimalScale: 2,
          parse: { locale: 'en-US', decimalSeparator: '.', thousandsSeparator: ',' },
          role: 'measure.additive',
          defaultAggregation: 'sum',
        },
      ],
      nullTokens: ['', 'NA'],
      decisions: {},
      createdAt: '2026-12-22T00:00:00.000Z',
    };
    const parsed = ImportSpecSchema.parse(raw);
    expect(parsed.applyNullTokens).toBe(true);
    expect(migrateImportSpec(raw)).toEqual(parsed);
    expect(() => migrateImportSpec({ specVersion: 99 })).toThrow(/Unsupported or invalid ImportSpec/);
  });
});
