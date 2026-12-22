// Text encoding detection (BOM, strict UTF-8, UTF-16, windows-1252, iso-8859-1) and decoding (FR-ING-003).
// Framework-free: uses standard TextDecoder / TextEncoder only.
import { hasUtf8Bom, hasUtf16Bom, looksLikeUtf16WithoutBom, startsWithBytes } from './format';
import type { BomKind, Confidence, TextEncoding } from './specs';

export interface EncodingDetectionResult {
  readonly encoding: TextEncoding;
  readonly confidence: Confidence;
  readonly bom: BomKind;
  readonly bomLength: number;
  readonly candidates: readonly TextEncoding[];
}

// Printable characters in Windows-1252 0x80-0x9F that are invalid C1 controls in ISO-8859-1.
const WIN1252_EXTRA = new Set([
  0x80, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8e, 0x91, 0x92, 0x93, 0x94, 0x95, 0x96,
  0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9e, 0x9f,
]);

export function detectEncoding(sampleBytes: Uint8Array): EncodingDetectionResult {
  if (startsWithBytes(sampleBytes, [0xff, 0xfe])) {
    return {
      encoding: 'utf-16le',
      confidence: 'high',
      bom: 'utf-16le',
      bomLength: 2,
      candidates: ['utf-16le', 'utf-8'],
    };
  }
  if (startsWithBytes(sampleBytes, [0xfe, 0xff])) {
    return {
      encoding: 'utf-16be',
      confidence: 'high',
      bom: 'utf-16be',
      bomLength: 2,
      candidates: ['utf-16be', 'utf-8'],
    };
  }
  if (hasUtf8Bom(sampleBytes)) {
    return {
      encoding: 'utf-8',
      confidence: 'high',
      bom: 'utf-8',
      bomLength: 3,
      candidates: ['utf-8'],
    };
  }

  const noBomUtf16 = looksLikeUtf16WithoutBom(sampleBytes);
  if (noBomUtf16) {
    return {
      encoding: noBomUtf16,
      confidence: 'medium',
      bom: 'none',
      bomLength: 0,
      candidates: [noBomUtf16, 'utf-8'],
    };
  }

  // Test strict UTF-8 validation. Only trim an incomplete trailing multi-byte sequence on a large head slice.
  const checkSlice = sampleBytes.length >= 4096 ? sampleBytes.subarray(0, sampleBytes.length - 3) : sampleBytes;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(checkSlice);
    return {
      encoding: 'utf-8',
      confidence: 'high',
      bom: 'none',
      bomLength: 0,
      candidates: ['utf-8', 'windows-1252', 'iso-8859-1'],
    };
  } catch {
    // Non-UTF-8 8-bit text: inspect 0x80-0x9F vs 0xA0-0xFF distribution.
  }

  let win1252ExtraCount = 0;
  let highByteCount = 0;
  for (let i = 0; i < sampleBytes.length; i++) {
    const b = sampleBytes[i] ?? 0;
    if (b >= 0x80) highByteCount += 1;
    if (WIN1252_EXTRA.has(b)) win1252ExtraCount += 1;
  }

  if (win1252ExtraCount > 0) {
    return {
      encoding: 'windows-1252',
      confidence: 'high',
      bom: 'none',
      bomLength: 0,
      candidates: ['windows-1252', 'iso-8859-1', 'utf-8'],
    };
  }

  // Only 0xA0-0xFF high bytes: windows-1252 and iso-8859-1 overlap here (mostly identical outside unused C1).
  return {
    encoding: 'windows-1252',
    confidence: highByteCount > 0 ? 'low' : 'high',
    bom: 'none',
    bomLength: 0,
    candidates: ['windows-1252', 'iso-8859-1'],
  };
}

export function stripBomOffset(bytes: Uint8Array, encoding: TextEncoding): number {
  if (encoding === 'utf-8' && hasUtf8Bom(bytes)) return 3;
  if ((encoding === 'utf-16le' || encoding === 'utf-16be') && hasUtf16Bom(bytes)) return 2;
  return 0;
}

export function decodeSampleBytes(sampleBytes: Uint8Array, encoding: TextEncoding): string {
  const offset = stripBomOffset(sampleBytes, encoding);
  // Label 'iso-8859-1' maps in WHATWG Encoding API to windows-1252 unless handled carefully;
  // decode true ISO-8859-1 directly via Latin1 byte->codepoint mapping so 0x80-0x9F stay distinct in previews.
  if (encoding === 'iso-8859-1') {
    let out = '';
    for (let i = offset; i < sampleBytes.length; i++) {
      out += String.fromCharCode(sampleBytes[i] ?? 0);
    }
    return out;
  }
  return new TextDecoder(encoding, { fatal: false }).decode(sampleBytes.subarray(offset));
}

export async function transcodeFileToUtf8Stream(
  blob: Blob,
  encoding: TextEncoding,
  signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array<ArrayBuffer>>> {
  const decoder = encoding === 'iso-8859-1' ? null : new TextDecoder(encoding, { fatal: false });
  const encoder = new TextEncoder();
  const reader = blob.stream().getReader();
  let firstChunk = true;

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        controller.error(new DOMException('Aborted', 'AbortError'));
        return;
      }
      const { done, value } = await reader.read();
      if (done) {
        if (decoder) {
          const tail = decoder.decode();
          if (tail.length > 0) controller.enqueue(encoder.encode(tail) as Uint8Array<ArrayBuffer>);
        }
        controller.close();
        return;
      }
      let slice = value;
      if (firstChunk) {
        firstChunk = false;
        const bomSkip = stripBomOffset(slice, encoding);
        if (bomSkip > 0) slice = slice.subarray(bomSkip);
      }
      if (encoding === 'iso-8859-1') {
        let str = '';
        for (let i = 0; i < slice.length; i++) str += String.fromCharCode(slice[i] ?? 0);
        if (str.length > 0) controller.enqueue(encoder.encode(str) as Uint8Array<ArrayBuffer>);
      } else if (decoder) {
        const str = decoder.decode(slice, { stream: true });
        if (str.length > 0) controller.enqueue(encoder.encode(str) as Uint8Array<ArrayBuffer>);
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  });
}
