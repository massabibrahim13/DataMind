import { describe, expect, it } from 'vitest';
import { IngestError } from './errors';
import { classifyOle2Header, inferTextFormat, sniffFileContainer } from './format';

describe('sniffFileContainer', () => {
  it('rejects empty files with EMPTY_FILE', () => {
    expect(() => sniffFileContainer('empty.csv', 0, new Uint8Array(0))).toThrow(IngestError);
    try {
      sniffFileContainer('empty.csv', 0, new Uint8Array(0));
    } catch (err) {
      expect((err as IngestError).code).toBe('EMPTY_FILE');
    }
  });

  it('rejects binary files disguised as .csv (PDF, PNG, JPEG, GZIP, Parquet, SQLite, PE)', () => {
    const enc = new TextEncoder();
    const cases: Uint8Array[] = [
      enc.encode('%PDF-1.7\n'),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
      new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
      enc.encode('PAR1\x00\x00'),
      enc.encode('SQLite format 3\0'),
      new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
    ];

    for (const head of cases) {
      try {
        sniffFileContainer('disguised.csv', head.length, head);
        expect.unreachable('expected UNSUPPORTED_FORMAT');
      } catch (err) {
        expect(err).toBeInstanceOf(IngestError);
        expect((err as IngestError).code).toBe('UNSUPPORTED_FORMAT');
      }
    }
  });

  it('rejects embedded NUL bytes in plain text files but allows UTF-16 BOM/pattern', () => {
    const badText = new Uint8Array([0x61, 0x2c, 0x62, 0x00, 0x0a]);
    try {
      sniffFileContainer('corrupt.csv', badText.length, badText);
      expect.unreachable('expected EMBEDDED_NUL');
    } catch (err) {
      expect((err as IngestError).code).toBe('EMBEDDED_NUL');
    }

    const utf16LeBom = new Uint8Array([0xff, 0xfe, 0x61, 0x00, 0x2c, 0x00, 0x62, 0x00]);
    expect(sniffFileContainer('unicode.csv', utf16LeBom.length, utf16LeBom).kind).toBe('text');
  });

  it('identifies ZIP containers regardless of extension', () => {
    const pk = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
    const res = sniffFileContainer('renamed.csv', pk.length, pk);
    expect(res.kind).toBe('zip');
    expect(res.extensionFormat).toBe('csv');
  });

  it('distinguishes OLE2 .xls workbooks from encrypted OOXML wrappers', () => {
    const oleHeader = new Uint8Array(512);
    oleHeader.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1], 0);

    const writeUtf16 = (target: Uint8Array, offset: number, name: string) => {
      for (let i = 0; i < name.length; i++) {
        target[offset + i * 2] = name.charCodeAt(i);
        target[offset + i * 2 + 1] = 0;
      }
    };

    const xlsBuf = oleHeader.slice();
    writeUtf16(xlsBuf, 128, 'Workbook');
    expect(classifyOle2Header(xlsBuf)).toBe('xls');
    expect(sniffFileContainer('legacy.xls', xlsBuf.length, xlsBuf).kind).toBe('ole2');

    const encBuf = oleHeader.slice();
    writeUtf16(encBuf, 128, 'EncryptedPackage');
    expect(classifyOle2Header(encBuf)).toBe('encrypted-ooxml');
    try {
      sniffFileContainer('locked.xlsx', encBuf.length, encBuf);
      expect.unreachable('expected PASSWORD_PROTECTED');
    } catch (err) {
      expect((err as IngestError).code).toBe('PASSWORD_PROTECTED');
    }
  });

  it('maps text format based on extension and tab delimiter', () => {
    expect(inferTextFormat('txt', ',')).toBe('txt');
    expect(inferTextFormat('csv', '\t')).toBe('tsv');
    expect(inferTextFormat('xlsx', ',')).toBe('csv');
  });
});
