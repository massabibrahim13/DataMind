import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import * as xlsxRaw from 'xlsx';
import { detectAndProposeImport } from './detect';
import { IngestError } from './errors';
import type { XlsxApi } from './excel';

const xlsx = xlsxRaw as unknown as XlsxApi & {
  utils: XlsxApi['utils'] & {
    aoa_to_sheet(data: unknown[][]): Record<string, unknown>;
    book_new(): Record<string, unknown>;
    book_append_sheet(wb: unknown, ws: unknown, name: string): void;
  };
  write(wb: unknown, opts: Record<string, unknown>): Uint8Array;
};

const loadXlsxNode = async () => xlsx as unknown as XlsxApi;

function buildMinimalXlsx(dimRef: string): Uint8Array {
  const enc = new TextEncoder();
  const files = [
    { name: '[Content_Types].xml', content: enc.encode('<Types/>') },
    {
      name: 'xl/workbook.xml',
      content: enc.encode('<workbook><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: enc.encode('<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'),
    },
    {
      name: 'xl/worksheets/sheet1.xml',
      content: enc.encode(`<worksheet><dimension ref="${dimRef}"/><sheetData/></worksheet>`),
    },
  ];
  const parts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const compressed = deflateRawSync(f.content);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(8, 8, true);
    lhv.setUint32(18, compressed.length, true);
    lhv.setUint32(22, f.content.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(10, 8, true);
    cdv.setUint32(20, compressed.length, true);
    cdv.setUint32(24, f.content.length, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    parts.push(lh, compressed);
    cdParts.push(cd);
    offset += lh.length + compressed.length;
  }
  const cdSize = cdParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const eov = new DataView(eocd.buffer);
  eov.setUint32(0, 0x06054b50, true);
  eov.setUint16(8, files.length, true);
  eov.setUint16(10, files.length, true);
  eov.setUint32(12, cdSize, true);
  eov.setUint32(16, offset, true);

  const out = new Uint8Array(offset + cdSize + eocd.length);
  let pos = 0;
  for (const p of [...parts, ...cdParts, eocd]) {
    out.set(p, pos);
    pos += p.length;
  }
  return out;
}

describe('detectAndProposeImport', () => {
  it('flags extension mismatch on a CSV renamed to .xlsx and proposes valid ImportSpec', async () => {
    const csvBytes = new TextEncoder().encode('id;amount;country\n1;12,50;DE\n2;8,25;FR\n');
    const blob = new Blob([csvBytes]);

    const res = await detectAndProposeImport({
      sourceId: 'src_1',
      specId: 'spec_1',
      fileName: 'actually_csv.xlsx',
      byteSize: blob.size,
      sha256: 'a'.repeat(64),
      blob,
      loadXlsx: loadXlsxNode,
    });

    expect(res.report.detectedFormat).toBe('csv');
    expect(res.report.extensionMismatch).toBe(true);
    expect(res.report.warnings.some((w) => w.code === 'EXTENSION_MISMATCH')).toBe(true);
    expect(res.proposedSpec.dialect?.delimiter).toBe(';');
    expect(res.proposedSpec.columns[1]?.parse.decimalSeparator).toBe(',');
  });

  it('rejects >8M-cell XLSX via cheap <dimension> check without ever invoking loadXlsx (U7)', async () => {
    const hugeDimXlsx = buildMinimalXlsx('A1:H1100000');
    const blob = new Blob([hugeDimXlsx as BlobPart]);
    const spyLoad = vi.fn(loadXlsxNode);

    try {
      await detectAndProposeImport({
        sourceId: 'src_huge',
        specId: 'spec_huge',
        fileName: 'huge.xlsx',
        byteSize: blob.size,
        sha256: 'b'.repeat(64),
        blob,
        loadXlsx: spyLoad,
      });
      expect.unreachable('expected OVER_LIMIT');
    } catch (err) {
      expect(err).toBeInstanceOf(IngestError);
      expect((err as IngestError).code).toBe('OVER_LIMIT');
    }
    expect(spyLoad).not.toHaveBeenCalled();
  });

  it('requires sheet_selection when workbook has multiple non-empty sheets and clears once chosen', async () => {
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(
      wb,
      xlsx.utils.aoa_to_sheet([
        ['id', 'val'],
        [1, 10],
      ]),
      'Sales',
    );
    xlsx.utils.book_append_sheet(
      wb,
      xlsx.utils.aoa_to_sheet([
        ['curr', 'rate'],
        ['EUR', 1.1],
      ]),
      'Rates',
    );
    const bytes = xlsx.write(wb, { type: 'array', bookType: 'xlsx' });
    const blob = new Blob([bytes as BlobPart]);

    const first = await detectAndProposeImport({
      sourceId: 'src_wb',
      specId: 'spec_wb1',
      fileName: 'finance.xlsx',
      byteSize: blob.size,
      sha256: 'c'.repeat(64),
      blob,
      loadXlsx: loadXlsxNode,
    });
    expect(first.report.needsDecision.some((d) => d.kind === 'sheet_selection')).toBe(true);

    const second = await detectAndProposeImport({
      sourceId: 'src_wb',
      specId: 'spec_wb2',
      fileName: 'finance.xlsx',
      byteSize: blob.size,
      sha256: 'c'.repeat(64),
      blob,
      loadXlsx: loadXlsxNode,
      overrides: { sheet: 'Rates' },
    });
    expect(second.report.needsDecision).toHaveLength(0);
    expect(second.report.selectedSheet).toBe('Rates');
    expect(second.proposedSpec.datasetName).toBe('finance - Rates');
  });
});
