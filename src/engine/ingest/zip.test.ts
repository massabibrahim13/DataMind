import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { DATASET_LIMITS } from '../limits';
import type { IngestError } from './errors';
import {
  parseA1RangeDimensions,
  readXlsxDimensionsCheap,
  readZipDirectory,
  validateZipEntries,
  type ZipEntryInfo,
} from './zip';

interface SyntheticZipFile {
  readonly name: string;
  readonly content: Uint8Array;
  readonly compress?: boolean;
}

function buildMinimalZip(files: readonly SyntheticZipFile[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const compressed = f.compress ? deflateRawSync(f.content) : f.content;
    const method = f.compress ? 8 : 0;

    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(8, method, true);
    lhv.setUint32(18, compressed.length, true);
    lhv.setUint32(22, f.content.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(10, method, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, f.content.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);

    parts.push(lh, compressed);
    cdParts.push(cd);
    offset += lh.length + compressed.length;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const eov = new DataView(eocd.buffer);
  eov.setUint32(0, 0x06054b50, true);
  eov.setUint16(8, files.length, true);
  eov.setUint16(10, files.length, true);
  eov.setUint32(12, cdSize, true);
  eov.setUint32(16, cdOffset, true);

  const out = new Uint8Array(cdOffset + cdSize + eocd.length);
  let pos = 0;
  for (const p of [...parts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('zip precheck and cheap <dimension> reader (U7)', () => {
  it('parses A1 range dimensions accurately', () => {
    expect(parseA1RangeDimensions('A1:D10')).toEqual({ rows: 10, cols: 4, cells: 40 });
    expect(parseA1RangeDimensions('A1:H1100000')).toEqual({ rows: 1_100_000, cols: 8, cells: 8_800_000 });
    expect(parseA1RangeDimensions('C3')).toEqual({ rows: 1, cols: 1, cells: 1 });
  });

  it('rejects zip archives exceeding compression ratio or total uncompressed size limits', () => {
    const bombRatio: ZipEntryInfo[] = [
      {
        fileName: '[Content_Types].xml',
        compressionMethod: 8,
        compressedSize: 100,
        uncompressedSize: 200,
        localHeaderOffset: 0,
      },
      {
        fileName: 'xl/workbook.xml',
        compressionMethod: 8,
        compressedSize: 100,
        uncompressedSize: 200,
        localHeaderOffset: 0,
      },
      {
        fileName: 'xl/worksheets/sheet1.xml',
        compressionMethod: 8,
        compressedSize: 1_000,
        uncompressedSize: (DATASET_LIMITS.zip.maxCompressionRatio + 5) * 1_000,
        localHeaderOffset: 0,
      },
    ];
    try {
      validateZipEntries(bombRatio);
      expect.unreachable('expected ZIP_BOMB');
    } catch (err) {
      expect((err as IngestError).code).toBe('ZIP_BOMB');
    }

    const hugeUncompressed: ZipEntryInfo[] = [
      {
        fileName: '[Content_Types].xml',
        compressionMethod: 8,
        compressedSize: 10_000_000,
        uncompressedSize: 600_000_000,
        localHeaderOffset: 0,
      },
      {
        fileName: 'xl/workbook.xml',
        compressionMethod: 8,
        compressedSize: 10_000_000,
        uncompressedSize: 500_000_000,
        localHeaderOffset: 0,
      },
    ];
    try {
      validateZipEntries(hugeUncompressed);
      expect.unreachable('expected ZIP_BOMB');
    } catch (err) {
      expect((err as IngestError).code).toBe('ZIP_BOMB');
    }
  });

  it('rejects arbitrary ZIP files that are not Excel workbooks', () => {
    const genericZip: ZipEntryInfo[] = [
      { fileName: 'README.txt', compressionMethod: 8, compressedSize: 50, uncompressedSize: 100, localHeaderOffset: 0 },
    ];
    try {
      validateZipEntries(genericZip);
      expect.unreachable('expected UNSUPPORTED_FORMAT');
    } catch (err) {
      expect((err as IngestError).code).toBe('UNSUPPORTED_FORMAT');
    }
  });

  it('rejects encrypted OOXML ZIP packages with PASSWORD_PROTECTED', () => {
    const encZip: ZipEntryInfo[] = [
      {
        fileName: 'EncryptedPackage',
        compressionMethod: 0,
        compressedSize: 100,
        uncompressedSize: 100,
        localHeaderOffset: 0,
      },
      {
        fileName: 'EncryptionInfo',
        compressionMethod: 0,
        compressedSize: 50,
        uncompressedSize: 50,
        localHeaderOffset: 0,
      },
    ];
    try {
      validateZipEntries(encZip);
      expect.unreachable('expected PASSWORD_PROTECTED');
    } catch (err) {
      expect((err as IngestError).code).toBe('PASSWORD_PROTECTED');
    }
  });

  it('throws CORRUPT_FILE when EOCD is missing', async () => {
    const garbage = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3, 4])]);
    await expect(readZipDirectory(garbage)).rejects.toMatchObject({ code: 'CORRUPT_FILE' });
  });

  it('reads deflated worksheet <dimension> tags cheaply without full parse (U7)', async () => {
    const enc = new TextEncoder();
    const zipBytes = buildMinimalZip([
      {
        name: '[Content_Types].xml',
        content: enc.encode('<Types/>'),
        compress: true,
      },
      {
        name: 'xl/workbook.xml',
        content: enc.encode(
          '<workbook><sheets><sheet name="Giant" sheetId="1" r:id="rId1"/><sheet name="Hidden" sheetId="2" state="hidden" r:id="rId2"/></sheets></workbook>',
        ),
        compress: true,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        content: enc.encode(
          '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="/xl/worksheets/sheet2.xml"/></Relationships>',
        ),
        compress: true,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        content: enc.encode('<worksheet><dimension ref="A1:H1100000"/><sheetData/></worksheet>'),
        compress: true,
      },
      {
        name: 'xl/worksheets/sheet2.xml',
        content: enc.encode('<worksheet><dimension ref="A1:C50"/><sheetData/></worksheet>'),
        compress: true,
      },
    ]);

    const blob = new Blob([zipBytes as BlobPart]);
    const entries = await readZipDirectory(blob);
    const check = validateZipEntries(entries);
    expect(check.isExcelWorkbook).toBe(true);

    const dims = await readXlsxDimensionsCheap(blob, entries);
    expect(dims).toHaveLength(2);
    expect(dims[0]).toMatchObject({
      sheetName: 'Giant',
      hidden: false,
      ref: 'A1:H1100000',
      rows: 1_100_000,
      cols: 8,
      cells: 8_800_000,
    });
    expect(dims[1]).toMatchObject({
      sheetName: 'Hidden',
      hidden: true,
      ref: 'A1:C50',
      cells: 150,
    });
  });
});
