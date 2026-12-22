// File format detection from magic bytes and container headers (FR-ING-001, FR-ING-002, DATA_INTEGRITY §3).
// Never trusts file extensions alone. Framework-free: no React or DOM imports.
import { IngestError } from './errors';
import type { FileFormat } from './specs';

export interface FormatDetectionResult {
  readonly detectedFormat: FileFormat | 'zip-unknown' | 'ole2-unknown';
  readonly extensionFormat: string | undefined;
  readonly extensionMismatch: boolean;
  readonly hasMacros: boolean;
}

const KNOWN_EXTENSIONS = new Set(['csv', 'tsv', 'txt', 'xlsx', 'xlsm', 'xls']);

export function getExtension(fileName: string): string | undefined {
  const dot = fileName.lastIndexOf('.');
  if (dot <= 0 || dot === fileName.length - 1) return undefined;
  return fileName.slice(dot + 1).toLowerCase();
}

export function startsWithBytes(buf: Uint8Array, sig: readonly number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

function matchesAscii(buf: Uint8Array, text: string): boolean {
  if (buf.length < text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (buf[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Inspects OLE2 directory entry names (UTF-16LE, 128 bytes per entry) from header/first sectors
 * to distinguish legacy Excel BIFF workbooks from encrypted OOXML wrappers.
 */
export function classifyOle2Header(headBytes: Uint8Array): 'xls' | 'encrypted-ooxml' | 'unknown' {
  // Scan UTF-16LE ASCII-like directory entry names present in the first 64 KB of an OLE2 file.
  const limit = Math.min(headBytes.length, 65_536);
  let ascii = '';
  for (let i = 0; i + 1 < limit; i += 2) {
    const lo = headBytes[i] ?? 0;
    const hi = headBytes[i + 1] ?? 0;
    if (hi === 0 && lo >= 0x20 && lo <= 0x7e) {
      ascii += String.fromCharCode(lo);
    } else if (ascii.length > 0) {
      ascii += '\n';
    }
  }
  if (/EncryptedPackage|EncryptionInfo/i.test(ascii)) {
    return 'encrypted-ooxml';
  }
  if (/Workbook|Book\b/i.test(ascii)) {
    return 'xls';
  }
  return 'unknown';
}

export function detectBinarySignature(headBytes: Uint8Array): string | null {
  if (matchesAscii(headBytes, '%PDF-')) return 'PDF document';
  if (startsWithBytes(headBytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'PNG image';
  if (startsWithBytes(headBytes, [0xff, 0xd8, 0xff])) return 'JPEG image';
  if (matchesAscii(headBytes, 'GIF87a') || matchesAscii(headBytes, 'GIF89a')) return 'GIF image';
  if (startsWithBytes(headBytes, [0x1f, 0x8b])) return 'GZIP archive';
  if (matchesAscii(headBytes, 'PAR1')) return 'Parquet file';
  if (matchesAscii(headBytes, 'SQLite format 3\0')) return 'SQLite database';
  if (startsWithBytes(headBytes, [0x7f, 0x45, 0x4c, 0x46])) return 'ELF binary';
  if (startsWithBytes(headBytes, [0x4d, 0x5a])) return 'Windows executable';
  return null;
}

export function hasUtf16Bom(headBytes: Uint8Array): boolean {
  return startsWithBytes(headBytes, [0xff, 0xfe]) || startsWithBytes(headBytes, [0xfe, 0xff]);
}

export function hasUtf8Bom(headBytes: Uint8Array): boolean {
  return startsWithBytes(headBytes, [0xef, 0xbb, 0xbf]);
}

/** Heuristic check for UTF-16 without BOM: alternating zero bytes in at least 35% of one parity. */
export function looksLikeUtf16WithoutBom(headBytes: Uint8Array): 'utf-16le' | 'utf-16be' | null {
  const sampleLen = Math.min(headBytes.length, 4096);
  if (sampleLen < 8) return null;
  let evenZero = 0;
  let oddZero = 0;
  let pairs = 0;
  for (let i = 0; i + 1 < sampleLen; i += 2) {
    pairs += 1;
    if (headBytes[i] === 0) evenZero += 1;
    if (headBytes[i + 1] === 0) oddZero += 1;
  }
  if (pairs === 0) return null;
  if (oddZero / pairs > 0.35 && evenZero / pairs < 0.05) return 'utf-16le';
  if (evenZero / pairs > 0.35 && oddZero / pairs < 0.05) return 'utf-16be';
  return null;
}

export function containsEmbeddedNul(headBytes: Uint8Array): boolean {
  for (let i = 0; i < headBytes.length; i++) {
    if (headBytes[i] === 0) return true;
  }
  return false;
}

export function sniffFileContainer(
  fileName: string,
  byteSize: number,
  headBytes: Uint8Array,
): {
  readonly kind: 'zip' | 'ole2' | 'text';
  readonly extensionFormat: string | undefined;
  readonly ole2Class?: 'xls' | 'encrypted-ooxml' | 'unknown';
} {
  if (byteSize === 0 || headBytes.length === 0) {
    throw new IngestError({
      code: 'EMPTY_FILE',
      title: 'This file is empty',
      explanation: `"${fileName}" contains 0 bytes, so there is no data to import.`,
      nextStep: 'Check that the file saved properly and choose a non-empty CSV or Excel file.',
    });
  }

  const ext = getExtension(fileName);
  const extensionFormat = ext && KNOWN_EXTENSIONS.has(ext) ? ext : ext;

  // PK\x03\x04 (local file header) or PK\x05\x06 (empty zip)
  if (startsWithBytes(headBytes, [0x50, 0x4b, 0x03, 0x04]) || startsWithBytes(headBytes, [0x50, 0x4b, 0x05, 0x06])) {
    return { kind: 'zip', extensionFormat };
  }

  // OLE2 compound document header: D0 CF 11 E0 A1 B1 1A E1
  if (startsWithBytes(headBytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
    const ole2Class = classifyOle2Header(headBytes);
    if (ole2Class === 'encrypted-ooxml') {
      throw new IngestError({
        code: 'PASSWORD_PROTECTED',
        title: 'This workbook is password-protected',
        explanation: 'DataMind cannot read encrypted Excel files because the workbook is locked.',
        nextStep: 'Remove the password protection in Excel, save a copy, and import it again.',
      });
    }
    if (ole2Class === 'unknown') {
      throw new IngestError({
        code: 'UNSUPPORTED_FORMAT',
        title: 'Unsupported binary file',
        explanation: `"${fileName}" is an OLE2 document (such as a Word or legacy binary file), not a readable Excel workbook.`,
        nextStep: 'Export the data as XLSX or CSV and import that file.',
      });
    }
    return { kind: 'ole2', extensionFormat, ole2Class };
  }

  const binarySig = detectBinarySignature(headBytes);
  if (binarySig) {
    throw new IngestError({
      code: 'UNSUPPORTED_FORMAT',
      title: 'Unsupported file format',
      explanation: `"${fileName}" appears to be a ${binarySig} rather than a CSV, TSV, or Excel file.`,
      nextStep: 'Choose a delimited text file (CSV, TSV, TXT) or an Excel workbook (XLSX, XLSM, XLS).',
    });
  }

  if (!hasUtf16Bom(headBytes) && !looksLikeUtf16WithoutBom(headBytes) && containsEmbeddedNul(headBytes)) {
    throw new IngestError({
      code: 'EMBEDDED_NUL',
      title: 'File contains binary NUL bytes',
      explanation: `"${fileName}" contains zero-byte (NUL) characters that are invalid in plain text or CSV files.`,
      nextStep:
        'Check whether the file is corrupted or in an unsupported binary format, then export as UTF-8 CSV or XLSX.',
    });
  }

  return { kind: 'text', extensionFormat };
}

export function inferTextFormat(extensionFormat: string | undefined, guessedDelimiter: string): FileFormat {
  if (guessedDelimiter === '\t' || extensionFormat === 'tsv') return 'tsv';
  if (extensionFormat === 'txt') return 'txt';
  return 'csv';
}
