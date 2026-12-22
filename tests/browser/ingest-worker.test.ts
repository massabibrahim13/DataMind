import { tableFromIPC } from 'apache-arrow';
import { afterEach, describe, expect, it } from 'vitest';
import * as xlsxRaw from 'xlsx';
import { IngestError } from '../../src/engine/ingest/errors';
import { getFileHandleAt, getOpfsRoot, removeOpfsEntry, tmpFileSegments } from '../../src/engine/storage/opfs';
import { createIngestWorkerSession } from '../../src/workers/ingest-client';

const xlsx = xlsxRaw as unknown as {
  utils: {
    aoa_to_sheet(data: unknown[][]): Record<string, unknown>;
    book_new(): Record<string, unknown>;
    book_append_sheet(wb: unknown, ws: unknown, name: string): void;
  };
  write(wb: unknown, opts: Record<string, unknown>): Uint8Array;
};

async function webCryptoSha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function compressRawDeflate(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function buildOversizedDimensionXlsx(dimRef: string): Promise<Uint8Array<ArrayBuffer>> {
  const enc = new TextEncoder();
  const files = [
    { name: '[Content_Types].xml', content: enc.encode('<Types/>') },
    {
      name: 'xl/workbook.xml',
      content: enc.encode('<workbook><sheets><sheet name="Big" sheetId="1" r:id="rId1"/></sheets></workbook>'),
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
    const compressed = await compressRawDeflate(f.content);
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

describe('Ingest Web Worker (OPFS staging, hash-wasm, lazy SheetJS, Arrow IPC, U7)', () => {
  const cleanupTmp: Array<readonly string[]> = [];

  afterEach(async () => {
    const root = await getOpfsRoot();
    for (const segs of cleanupTmp) {
      await removeOpfsEntry(root, segs).catch(() => undefined);
    }
    cleanupTmp.length = 0;
  });

  it('streams CSV into OPFS /tmp/, computes hash-wasm SHA-256 matching WebCrypto, and supports redetect + UTF-16 transcode', async () => {
    const session = createIngestWorkerSession();
    try {
      const csvText = 'id;city;amount\n1;Zürich;12,50\n2;Paris;8,00\n';
      const bytes = new TextEncoder().encode(csvText);
      const expectedHash = await webCryptoSha256(bytes);
      const tmpSegs = tmpFileSegments('test-csv.original');
      const utf8Segs = tmpFileSegments('test-csv.utf8');
      cleanupTmp.push(tmpSegs, utf8Segs);

      const staged = await session.stageAndDetect({
        file: new Blob([bytes]),
        fileName: 'sales.csv',
        sourceId: 'src_browser_1',
        specId: 'spec_browser_1',
        tmpOriginalSegments: tmpSegs,
      });

      expect(staged.sha256).toBe(expectedHash);
      expect(staged.report.detectedFormat).toBe('csv');
      expect(staged.proposedSpec.dialect?.delimiter).toBe(';');

      const root = await getOpfsRoot();
      const fh = await getFileHandleAt(root, tmpSegs, false);
      expect((await fh.getFile()).size).toBe(bytes.byteLength);

      const prepUtf8 = await session.prepareCsvUtf8Tmp({
        sourceOpfsSegments: tmpSegs,
        encoding: 'utf-8',
        targetTmpSegments: utf8Segs,
      });
      expect(prepUtf8.transcoded).toBe(false);

      // Redetect with override delimiter ',' without re-hashing
      const redetected = await session.redetect({
        sourceId: 'src_browser_1',
        specId: 'spec_browser_2',
        overrides: { delimiter: ',' },
      });
      expect(redetected.sha256).toBe(expectedHash);
      expect(redetected.proposedSpec.dialect?.delimiter).toBe(',');
    } finally {
      session.dispose();
    }
  });

  it('lazy-loads SheetJS inside worker and extracts an Excel sheet to Arrow IPC', async () => {
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(
      wb,
      xlsx.utils.aoa_to_sheet([
        ['sku', 'qty', 'price'],
        ['001', 3, 19.95],
        ['002', 5, 4.5],
      ]),
      'Orders',
    );
    const bytes = new Uint8Array(xlsx.write(wb, { type: 'array', bookType: 'xlsx' }));
    const tmpSegs = tmpFileSegments('test-xlsx.original');
    cleanupTmp.push(tmpSegs);

    const session = createIngestWorkerSession();
    try {
      const detected = await session.stageAndDetect({
        file: new Blob([bytes]),
        fileName: 'orders.xlsx',
        sourceId: 'src_xlsx_1',
        specId: 'spec_xlsx_1',
        tmpOriginalSegments: tmpSegs,
      });

      expect(detected.report.detectedFormat).toBe('xlsx');
      expect(detected.proposedSpec.columns.map((c) => c.name)).toEqual(['sku', 'qty', 'price']);

      const arrowRes = await session.extractExcelToArrow({
        sourceOpfsSegments: tmpSegs,
        spec: detected.proposedSpec,
      });
      expect(arrowRes.rowCount).toBe(2);

      const arrowTable = tableFromIPC(arrowRes.arrowIpc);
      expect(arrowTable.numRows).toBe(2);
      expect(arrowTable.schema.fields.map((f) => f.name)).toEqual([
        '_dm_row_id',
        '_dm_src_ref',
        'raw_0',
        'raw_1',
        'raw_2',
      ]);
      expect(arrowTable.getChild('raw_0')?.get(0)).toBe('001');
      expect(arrowTable.getChild('_dm_src_ref')?.get(1)).toBe('Orders!A3');
    } finally {
      session.dispose();
    }
  });

  it('rejects >8M-cell XLSX in milliseconds via U7 cheap <dimension> check in worker', async () => {
    const oversized = await buildOversizedDimensionXlsx('A1:H1100000');
    const session = createIngestWorkerSession();
    try {
      await expect(
        session.stageAndDetect({
          file: new Blob([oversized]),
          fileName: 'oversized.xlsx',
          sourceId: 'src_oversized',
          specId: 'spec_oversized',
          stageToOpfs: false,
        }),
      ).rejects.toMatchObject({ code: 'OVER_LIMIT' });
    } finally {
      session.dispose();
    }
  });

  it('terminates cleanly on cancel with CANCELLED IngestError', async () => {
    const session = createIngestWorkerSession();
    const pending = session.stageAndDetect({
      file: new Blob([new Uint8Array(1_024 * 1_024)]),
      fileName: 'large.csv',
      sourceId: 'src_cancel',
      specId: 'spec_cancel',
      stageToOpfs: false,
    });
    session.cancel();
    await expect(pending).rejects.toBeInstanceOf(IngestError);
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});
