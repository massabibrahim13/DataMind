// ZIP central-directory inspector, zip-bomb guard, and cheap XLSX <dimension> reader (U7, FR-ING-017).
// Uses Blob slicing + built-in DecompressionStream('deflate-raw'), avoiding full workbook parse or JS ZIP libs.
import { DATASET_LIMITS } from '../limits';
import { IngestError } from './errors';

export interface ZipEntryInfo {
  readonly fileName: string;
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

export interface ZipPrecheckResult {
  readonly entries: readonly ZipEntryInfo[];
  readonly totalUncompressedBytes: number;
  readonly maxCompressionRatio: number;
  readonly hasMacros: boolean;
  readonly isExcelWorkbook: boolean;
  readonly isEncrypted: boolean;
}

export interface CheapSheetDimension {
  readonly sheetName: string;
  readonly targetPath: string;
  readonly hidden: boolean;
  readonly ref: string | undefined;
  readonly rows: number;
  readonly cols: number;
  readonly cells: number;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function readU64(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * 2 ** 32 + lo;
}

const decoder = new TextDecoder('utf-8');

/** Parses ZIP Central Directory headers from a Blob/File without loading the entire archive into memory. */
export async function readZipDirectory(blob: Blob): Promise<ZipEntryInfo[]> {
  const tailSize = Math.min(blob.size, 65_558);
  const tailBytes = new Uint8Array(await blob.slice(blob.size - tailSize, blob.size).arrayBuffer());
  const tailView = new DataView(tailBytes.buffer, tailBytes.byteOffset, tailBytes.byteLength);

  let eocdPos = -1;
  for (let i = tailBytes.length - 22; i >= 0; i--) {
    if (tailBytes[i] === 0x50 && tailBytes[i + 1] === 0x4b && tailBytes[i + 2] === 0x05 && tailBytes[i + 3] === 0x06) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos === -1) {
    throw new IngestError({
      code: 'CORRUPT_FILE',
      title: 'Corrupt or truncated workbook',
      explanation: 'The ZIP directory at the end of this Excel file is missing or incomplete.',
      nextStep: 'Re-save or re-download the workbook and try importing again.',
    });
  }

  let cdSize = readU32(tailView, eocdPos + 12);
  let cdOffset = readU32(tailView, eocdPos + 16);
  let entryCount = readU16(tailView, eocdPos + 10);

  // Zip64 End of Central Directory locator sits 20 bytes before EOCD when fields are 0xFFFF / 0xFFFFFFFF.
  if ((cdOffset === 0xffffffff || cdSize === 0xffffffff || entryCount === 0xffff) && eocdPos >= 20) {
    const locPos = eocdPos - 20;
    if (
      tailBytes[locPos] === 0x50 &&
      tailBytes[locPos + 1] === 0x4b &&
      tailBytes[locPos + 2] === 0x06 &&
      tailBytes[locPos + 3] === 0x07
    ) {
      const zip64EocdOffset = readU64(tailView, locPos + 8);
      if (zip64EocdOffset + 56 <= blob.size) {
        const z64 = new DataView(await blob.slice(zip64EocdOffset, zip64EocdOffset + 56).arrayBuffer());
        if (readU32(z64, 0) === 0x06064b50) {
          entryCount = readU64(z64, 32);
          cdSize = readU64(z64, 40);
          cdOffset = readU64(z64, 48);
        }
      }
    }
  }

  if (cdOffset + cdSize > blob.size || cdSize > 64_000_000) {
    throw new IngestError({
      code: 'CORRUPT_FILE',
      title: 'Corrupt workbook directory',
      explanation: 'The internal index of this ZIP workbook points outside the file bounds.',
      nextStep: 'Re-save the workbook in Excel or export the data as CSV.',
    });
  }

  const cdBytes = new Uint8Array(await blob.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const cdView = new DataView(cdBytes.buffer, cdBytes.byteOffset, cdBytes.byteLength);
  const entries: ZipEntryInfo[] = [];
  let pos = 0;

  while (pos + 46 <= cdBytes.length && entries.length < entryCount) {
    if (readU32(cdView, pos) !== 0x02014b50) break;
    const method = readU16(cdView, pos + 10);
    let compSize = readU32(cdView, pos + 20);
    let uncompSize = readU32(cdView, pos + 24);
    const nameLen = readU16(cdView, pos + 28);
    const extraLen = readU16(cdView, pos + 30);
    const commentLen = readU16(cdView, pos + 32);
    let localOffset = readU32(cdView, pos + 42);

    const nameStart = pos + 46;
    if (nameStart + nameLen > cdBytes.length) break;
    const fileName = decoder.decode(cdBytes.subarray(nameStart, nameStart + nameLen));

    // Read Zip64 extra field (tag 0x0001) if any 32-bit size/offset is saturated.
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      let ex = nameStart + nameLen;
      const exEnd = Math.min(cdBytes.length, ex + extraLen);
      while (ex + 4 <= exEnd) {
        const tag = readU16(cdView, ex);
        const size = readU16(cdView, ex + 2);
        if (tag === 0x0001) {
          let cursor = ex + 4;
          if (uncompSize === 0xffffffff && cursor + 8 <= exEnd) {
            uncompSize = readU64(cdView, cursor);
            cursor += 8;
          }
          if (compSize === 0xffffffff && cursor + 8 <= exEnd) {
            compSize = readU64(cdView, cursor);
            cursor += 8;
          }
          if (localOffset === 0xffffffff && cursor + 8 <= exEnd) {
            localOffset = readU64(cdView, cursor);
          }
          break;
        }
        ex += 4 + size;
      }
    }

    entries.push({
      fileName,
      compressionMethod: method,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      localHeaderOffset: localOffset,
    });

    pos = nameStart + nameLen + extraLen + commentLen;
  }

  return entries;
}

export function validateZipEntries(entries: readonly ZipEntryInfo[]): ZipPrecheckResult {
  if (entries.length === 0) {
    throw new IngestError({
      code: 'CORRUPT_FILE',
      title: 'Corrupt or empty ZIP workbook',
      explanation: 'No readable workbook entries were found inside this ZIP container.',
      nextStep: 'Re-save the workbook in Excel and try again.',
    });
  }

  let totalUncompressedBytes = 0;
  let maxCompressionRatio = 0;
  let hasMacros = false;
  let hasWorkbookXml = false;
  let hasContentTypes = false;
  let isEncrypted = false;

  for (const entry of entries) {
    totalUncompressedBytes += entry.uncompressedSize;
    const ratio = entry.compressedSize > 0 ? entry.uncompressedSize / entry.compressedSize : 1;
    if (ratio > maxCompressionRatio) maxCompressionRatio = ratio;

    if (
      totalUncompressedBytes > DATASET_LIMITS.zip.maxUncompressedBytes ||
      ratio > DATASET_LIMITS.zip.maxCompressionRatio
    ) {
      throw new IngestError({
        code: 'ZIP_BOMB',
        title: 'Archive rejected by safety limit',
        explanation:
          'This compressed workbook expands beyond the allowed safety limit (over 1 GB uncompressed or compression ratio over 200:1).',
        nextStep: 'Check that the file is a genuine workbook, or save the needed sheet as a CSV file.',
        technicalDetails: `entry=${entry.fileName}, uncompressed=${entry.uncompressedSize}, total=${totalUncompressedBytes}, ratio=${ratio.toFixed(1)}:1`,
      });
    }

    const lower = entry.fileName.toLowerCase();
    if (lower === 'xl/workbook.xml') hasWorkbookXml = true;
    if (lower === '[content_types].xml') hasContentTypes = true;
    if (lower.endsWith('vbaproject.bin')) hasMacros = true;
    if (lower === 'encryptedpackage' || lower === 'encryptioninfo') isEncrypted = true;
  }

  if (isEncrypted) {
    throw new IngestError({
      code: 'PASSWORD_PROTECTED',
      title: 'This workbook is password-protected',
      explanation: 'DataMind cannot read encrypted Excel files.',
      nextStep: 'Remove the password in Excel, save an unencrypted copy, and import it again.',
    });
  }

  const isExcelWorkbook = hasWorkbookXml && hasContentTypes;
  if (!isExcelWorkbook) {
    throw new IngestError({
      code: 'UNSUPPORTED_FORMAT',
      title: 'Unsupported ZIP archive',
      explanation: 'This file is a ZIP archive, not an XLSX or XLSM Excel workbook.',
      nextStep: 'Extract the CSV or Excel workbook inside the archive and import that file directly.',
    });
  }

  return {
    entries,
    totalUncompressedBytes,
    maxCompressionRatio,
    hasMacros,
    isExcelWorkbook,
    isEncrypted,
  };
}

/** Extracts the first `maxOutputBytes` of a single ZIP entry using Web Streams DecompressionStream. */
export async function readZipEntryHeadText(blob: Blob, entry: ZipEntryInfo, maxOutputBytes = 65_536): Promise<string> {
  const lh = new DataView(await blob.slice(entry.localHeaderOffset, entry.localHeaderOffset + 30).arrayBuffer());
  if (readU32(lh, 0) !== 0x04034b50) {
    throw new IngestError({
      code: 'CORRUPT_FILE',
      title: 'Corrupt workbook entry',
      explanation: `Could not read ZIP entry "${entry.fileName}".`,
      nextStep: 'Re-save the workbook in Excel and import again.',
    });
  }
  const nameLen = readU16(lh, 26);
  const extraLen = readU16(lh, 28);
  const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
  // Read slightly more than compressedSize when bounded, or slice exact compressed bytes.
  const dataEnd = Math.min(blob.size, dataStart + entry.compressedSize);
  const compBlob = blob.slice(dataStart, dataEnd);

  if (entry.compressionMethod === 0) {
    const bytes = new Uint8Array(await compBlob.slice(0, maxOutputBytes).arrayBuffer());
    return decoder.decode(bytes);
  }
  if (entry.compressionMethod !== 8) {
    throw new IngestError({
      code: 'CORRUPT_FILE',
      title: 'Unsupported ZIP compression method',
      explanation: `Workbook entry "${entry.fileName}" uses compression method ${entry.compressionMethod}, which is unsupported.`,
      nextStep: 'Re-save the workbook in Excel and try again.',
    });
  }

  const decompressed = compBlob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = decompressed.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (total < maxOutputBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const take = Math.min(value.byteLength, maxOutputBytes - total);
      chunks.push(take === value.byteLength ? value : value.subarray(0, take));
      total += take;
      if (total >= maxOutputBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return decoder.decode(out);
}

export function parseA1RangeDimensions(ref: string): { rows: number; cols: number; cells: number } {
  const clean = ref.trim().toUpperCase();
  const [startRef, endRef = startRef] = clean.split(':');
  const parseCell = (cell: string) => {
    const m = /^([A-Z]+)(\d+)$/.exec(cell);
    if (!m) return null;
    const colStr = m[1] ?? '';
    const rowNum = Number(m[2]);
    let col = 0;
    for (let i = 0; i < colStr.length; i++) {
      col = col * 26 + (colStr.charCodeAt(i) - 64);
    }
    return { row: rowNum, col };
  };
  const a = startRef ? parseCell(startRef) : null;
  const b = endRef ? parseCell(endRef) : null;
  if (!a || !b) return { rows: 0, cols: 0, cells: 0 };
  const rows = Math.max(0, b.row - a.row + 1);
  const cols = Math.max(0, b.col - a.col + 1);
  return { rows, cols, cells: rows * cols };
}

/**
 * Cheap pre-parse of XLSX sheet dimensions without invoking SheetJS (U7).
 * Reads xl/workbook.xml, xl/_rels/workbook.xml.rels, and the top of each worksheet XML.
 */
export async function readXlsxDimensionsCheap(
  blob: Blob,
  entries: readonly ZipEntryInfo[],
): Promise<CheapSheetDimension[]> {
  const byPath = new Map(entries.map((e) => [e.fileName.toLowerCase(), e]));
  const wbEntry = byPath.get('xl/workbook.xml');
  const relsEntry = byPath.get('xl/_rels/workbook.xml.rels');
  if (!wbEntry || !relsEntry) return [];

  const [wbXml, relsXml] = await Promise.all([
    readZipEntryHeadText(blob, wbEntry, 512_000),
    readZipEntryHeadText(blob, relsEntry, 512_000),
  ]);

  const relTargets = new Map<string, string>();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/gi)) {
    const attrs = m[1] ?? '';
    const id = /\bId="([^"]+)"/i.exec(attrs)?.[1];
    const target = /\bTarget="([^"]+)"/i.exec(attrs)?.[1];
    if (id && target) {
      const normalized = target.startsWith('/') ? target.slice(1) : target.startsWith('xl/') ? target : `xl/${target}`;
      relTargets.set(id, normalized);
    }
  }

  const results: CheapSheetDimension[] = [];
  for (const m of wbXml.matchAll(/<sheet\b([^>]+)\/?>/gi)) {
    const attrs = m[1] ?? '';
    const name = decodeXmlEntities(/\bname="([^"]+)"/i.exec(attrs)?.[1] ?? '');
    const state = /\bstate="([^"]+)"/i.exec(attrs)?.[1];
    const rId = /\br:id="([^"]+)"/i.exec(attrs)?.[1];
    if (!name || !rId) continue;

    const targetPath = relTargets.get(rId);
    if (!targetPath) continue;
    const sheetEntry = byPath.get(targetPath.toLowerCase());
    if (!sheetEntry) continue;

    // <dimension ref="..."/> sits right near the start of every worksheet XML (first few KB).
    const headXml = await readZipEntryHeadText(blob, sheetEntry, 16_384);
    const dimRef = /<dimension\b[^>]*\bref="([^"]+)"/i.exec(headXml)?.[1];
    const dims = dimRef ? parseA1RangeDimensions(dimRef) : { rows: 0, cols: 0, cells: 0 };

    results.push({
      sheetName: name,
      targetPath,
      hidden: state === 'hidden' || state === 'veryHidden',
      ref: dimRef,
      rows: dims.rows,
      cols: dims.cols,
      cells: dims.cells,
    });
  }

  return results;
}

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'");
}
