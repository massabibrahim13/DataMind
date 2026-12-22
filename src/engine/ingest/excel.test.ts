import { describe, expect, it } from 'vitest';
import * as xlsxRaw from 'xlsx';
import { extractExcelRegion, summarizeExcelWorkbook, type XlsxApi, type XlsxWorkbook } from './excel';

const xlsx = xlsxRaw as unknown as XlsxApi & {
  utils: XlsxApi['utils'] & {
    aoa_to_sheet(data: unknown[][]): Record<string, unknown>;
    book_new(): XlsxWorkbook;
    book_append_sheet(wb: XlsxWorkbook, ws: unknown, name: string): void;
  };
  write(wb: XlsxWorkbook, opts: Record<string, unknown>): Uint8Array;
};

describe('Excel sheet analysis and extraction', () => {
  it('handles multi-row merged headers, title banners, merged data decisions, formulas, hidden flags, and precision numbers', () => {
    const ws = xlsx.utils.aoa_to_sheet([
      ['Annual Revenue Breakdown'],
      ['Region', 'Q1', '', 'Q2', 'Margin'],
      ['', 'Units', 'Revenue', 'Revenue', 'Share'],
      ['North', 100, 1234.5678, 1500.25, 0.12345],
      ['', 50, 400.12, 420.5, 0.1],
    ]);
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }, // title banner row 0
      { s: { r: 1, c: 1 }, e: { r: 1, c: 2 } }, // Q1 header spans col 1..2
      { s: { r: 3, c: 0 }, e: { r: 4, c: 0 } }, // North merged data cell rows 3..4
    ];
    ws['!rows'] = [undefined, undefined, undefined, undefined, { hidden: true }];
    // Add precise currency & percent formats and a formula cell without cached value
    const revCell = ws.C4 as { t?: string; v?: number; z?: string };
    revCell.z = '$#,##0';
    const pctCell = ws.E4 as { t?: string; v?: number; z?: string };
    pctCell.z = '0.0%';
    ws.D5 = { t: 'e', f: 'C5*1.05', z: '$#,##0.00' }; // formula with no cached v

    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Summary');

    const summary = summarizeExcelWorkbook(wb, xlsx);
    expect(summary.sheets).toHaveLength(1);
    const sheet = summary.sheets[0];
    if (!sheet) throw new Error('Expected sheet');
    expect(sheet.hasHiddenRows).toBe(true);
    expect(sheet.hasMergedDataCells).toBe(true);
    expect(sheet.hasFormulasWithoutCache).toBe(true);
    expect(sheet.regions).toHaveLength(1);
    const firstRegion = sheet.regions[0];
    if (!firstRegion) throw new Error('Expected region');
    expect(firstRegion.headerRows).toEqual([1, 2]);
    expect(firstRegion.confidence).toBe('medium');

    const keepTopLeft = extractExcelRegion(wb, xlsx, 'Summary', firstRegion);
    expect(keepTopLeft.headers).toEqual(['Region', 'Q1 - Units', 'Q1 - Revenue', 'Q2 - Revenue', 'Margin - Share']);
    expect(keepTopLeft.needsDecision.some((d) => d.kind === 'merged_data_cells')).toBe(true);
    expect(keepTopLeft.warnings.some((w) => w.code === 'FORMULAS_WITHOUT_CACHE')).toBe(true);
    // Exact unrounded cell.v preserved + format hints emitted separately
    expect(keepTopLeft.stagingRows[0]?.values).toEqual(['North', '100', '1234.5678', '1500.25', '0.12345']);
    expect(keepTopLeft.columnHints[2]?.currencySymbol).toBe('$');
    expect(keepTopLeft.columnHints[4]?.isPercent).toBe(true);
    // Merged data row 2 defaults to null in keep-top-left; formula without cache is null
    expect(keepTopLeft.stagingRows[1]?.values[0]).toBeNull();
    expect(keepTopLeft.stagingRows[1]?.values[3]).toBeNull();

    const repeatMerged = extractExcelRegion(wb, xlsx, 'Summary', firstRegion, {
      mergedDataPolicy: 'repeat',
    });
    expect(repeatMerged.needsDecision).toHaveLength(0);
    expect(repeatMerged.stagingRows[1]?.values[0]).toBe('North');
  });

  it('detects separated rectangular regions on one worksheet', () => {
    const ws = xlsx.utils.aoa_to_sheet([
      ['A', 'B', '', 'X', 'Y'],
      [1, 2, '', 10, 20],
      [3, 4, '', 30, 40],
      [],
      ['Bottom1', 'Bottom2'],
      [5, 6],
    ]);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Multi');

    const summary = summarizeExcelWorkbook(wb, xlsx);
    expect(summary.sheets[0]?.regions).toHaveLength(3);
  });

  it('parses 1904 date workbooks correctly without 1462-day offset bug', () => {
    const ws = xlsx.utils.aoa_to_sheet([['date_col'], [43830]]);
    ws.A2 = { t: 'n', v: 43830, z: 'yyyy-mm-dd' };
    const wb = xlsx.utils.book_new();
    wb.Workbook = { WBProps: { date1904: true } };
    xlsx.utils.book_append_sheet(wb, ws, 'Dates');

    const bytes = xlsx.write(wb, { type: 'array', bookType: 'xlsx' });
    const reread = xlsx.read(bytes, { type: 'array', dense: true, cellNF: true, bookVBA: false, cellDates: false });
    const summary = summarizeExcelWorkbook(reread, xlsx);
    expect(summary.date1904).toBe(true);
    const region = summary.sheets[0]?.regions[0];
    if (!region) throw new Error('Expected region');
    const extracted = extractExcelRegion(reread, xlsx, 'Dates', region);
    expect(extracted.stagingRows[0]?.values[0]).toBe('2024-01-01');
  });
});
