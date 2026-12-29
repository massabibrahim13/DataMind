// Excel date serial conversion (1900 and 1904 systems) and number-format inspection (DATA_INTEGRITY §3.7).
// Avoids JS local timezone Date shifts entirely. Framework-free: no React or DOM imports.

const MS_PER_DAY = 86_400_000;
// In the 1900 date system, Excel treats 1900 as a leap year (serial 60 = bogus 1900-02-29),
// so serials >= 61 correspond to days since 1899-12-30 UTC (matching 45292 -> 2024-01-01).
const EPOCH_1900_ADJUSTED_MS = Date.UTC(1899, 11, 30);
// In the 1904 date system, serial 0 = 1904-01-01 UTC (matching 45658 -> 2029-01-02).
const EPOCH_1904_MS = Date.UTC(1904, 0, 1);

export interface ExcelDateValue {
  readonly kind: 'date' | 'datetime';
  readonly iso: string;
}

export function excelSerialToIso(serial: number, date1904: boolean): ExcelDateValue | null {
  if (!Number.isFinite(serial) || serial < 0) return null;

  const wholeDays = Math.floor(serial);
  const fraction = serial - wholeDays;
  let totalSeconds = Math.round(fraction * 86_400);
  let dayOffset = wholeDays;
  if (totalSeconds >= 86_400) {
    dayOffset += 1;
    totalSeconds -= 86_400;
  }

  let dateMs: number;
  if (date1904) {
    dateMs = EPOCH_1904_MS + dayOffset * MS_PER_DAY;
  } else {
    if (dayOffset === 60) {
      // Bogus 1900-02-29 in Excel's 1900 leap-year bug: clamp to 1900-02-28 rather than shifting March.
      dateMs = Date.UTC(1900, 1, 28);
    } else if (dayOffset < 60) {
      dateMs = Date.UTC(1899, 11, 31) + dayOffset * MS_PER_DAY;
    } else {
      dateMs = EPOCH_1900_ADJUSTED_MS + dayOffset * MS_PER_DAY;
    }
  }

  const d = new Date(dateMs);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');

  if (totalSeconds === 0) {
    return { kind: 'date', iso: `${year}-${month}-${day}` };
  }

  const hh = String(Math.floor(totalSeconds / 3600)).padStart(2, '0');
  const mm = String(Math.floor((totalSeconds % 3600) / 60)).padStart(2, '0');
  const ss = String(totalSeconds % 60).padStart(2, '0');
  return { kind: 'datetime', iso: `${year}-${month}-${day} ${hh}:${mm}:${ss}` };
}

/** Strips quoted strings, escaped chars, and [locale/color] brackets before inspecting format tokens. */
function stripFormatLiterals(numFmt: string): string {
  return numFmt
    .replace(/"[^"]*"/g, '')
    .replace(/\\./g, '')
    .replace(/\[[^\]]*\]/g, '')
    .toLowerCase();
}

export function isExcelDateFormat(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  const cleaned = stripFormatLiterals(numFmt);
  if (cleaned === 'general' || cleaned.includes('#') || cleaned.includes('0.0') || cleaned.includes('%')) {
    return false;
  }
  return /[yd]/.test(cleaned) || (/m/.test(cleaned) && /[h:/-]/.test(cleaned));
}

export function isExcelTimeOnlyFormat(numFmt: string | undefined): boolean {
  if (!numFmt) return false;
  const cleaned = stripFormatLiterals(numFmt);
  return /[hs]/.test(cleaned) && !/[yd]/.test(cleaned);
}
