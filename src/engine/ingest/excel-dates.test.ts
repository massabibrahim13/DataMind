import { describe, expect, it } from 'vitest';
import { excelSerialToIso, isExcelDateFormat, isExcelTimeOnlyFormat } from './excel-dates';

describe('Excel date serial conversion', () => {
  it('converts 1900 system serials accurately including leap bug clamp and fractional times', () => {
    expect(excelSerialToIso(1, false)).toEqual({ kind: 'date', iso: '1900-01-01' });
    expect(excelSerialToIso(59, false)).toEqual({ kind: 'date', iso: '1900-02-28' });
    // Serial 60 is Excel's bogus 1900-02-29; clamped without shifting March dates.
    expect(excelSerialToIso(60, false)).toEqual({ kind: 'date', iso: '1900-02-28' });
    expect(excelSerialToIso(61, false)).toEqual({ kind: 'date', iso: '1900-03-01' });
    expect(excelSerialToIso(45292, false)).toEqual({ kind: 'date', iso: '2024-01-01' });
    expect(excelSerialToIso(45292.5, false)).toEqual({ kind: 'datetime', iso: '2024-01-01 12:00:00' });
  });

  it('converts 1904 Macintosh date system serials accurately', () => {
    expect(excelSerialToIso(0, true)).toEqual({ kind: 'date', iso: '1904-01-01' });
    // 2024-01-01 in 1904 system = 45292 - 1462 = 43830; 45658 = 2029-01-02.
    expect(excelSerialToIso(43830, true)).toEqual({ kind: 'date', iso: '2024-01-01' });
    expect(excelSerialToIso(45658, true)).toEqual({ kind: 'date', iso: '2029-01-02' });
  });

  it('identifies date and time number formats while ignoring literals and bracket colors', () => {
    expect(isExcelDateFormat('yyyy-mm-dd')).toBe(true);
    expect(isExcelDateFormat('[$-409]mm/dd/yy;@')).toBe(true);
    expect(isExcelDateFormat('$#,##0.00;[Red]($#,##0.00)')).toBe(false);
    expect(isExcelDateFormat('0 "days"')).toBe(false);
    expect(isExcelTimeOnlyFormat('hh:mm:ss')).toBe(true);
    expect(isExcelTimeOnlyFormat('yyyy-mm-dd hh:mm')).toBe(false);
  });
});
