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
      for (;;) {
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
          if (str.length > 0) {
            controller.enqueue(encoder.encode(str) as Uint8Array<ArrayBuffer>);
            return;
          }
        } else if (decoder) {
          const str = decoder.decode(slice, { stream: true });
          if (str.length > 0) {
            controller.enqueue(encoder.encode(str) as Uint8Array<ArrayBuffer>);
            return;
          }
        }
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  });
}

export interface MixedEolNormalizeOptions {
  readonly delimiter?: string | undefined;
  readonly quote?: string | undefined;
  readonly escape?: string | undefined;
}

/**
 * Stateful, chunk-boundary-safe UTF-8 CSV unquoted line-ending normalizer.
 * Converts `\r\n` and bare `\r` record terminators outside quoted fields into `\n` while
 * preserving bytes inside quoted fields verbatim and keeping 1-to-1 physical line numbers.
 */
class MixedCsvEolChunkNormalizer {
  private readonly delimByte: number;
  private readonly quoteByte: number;
  private readonly escapeByte: number;
  private inQuotes = false;
  private atFieldStart = true;
  private pendingQuoteInQuotes = false;
  private pendingEscapeInQuotes = false;
  private pendingCrOutsideQuotes = false;

  constructor(options?: MixedEolNormalizeOptions) {
    const delim = options?.delimiter ?? ',';
    const quote = options?.quote ?? '"';
    const escapeCh = options?.escape ?? quote;
    this.delimByte = delim.length > 0 ? delim.charCodeAt(0) & 0xff : 0x2c;
    this.quoteByte = quote.length > 0 ? quote.charCodeAt(0) & 0xff : 0;
    this.escapeByte = escapeCh.length > 0 ? escapeCh.charCodeAt(0) & 0xff : 0;
  }

  processChunk(chunk: Uint8Array): Uint8Array<ArrayBuffer> {
    // At most chunk.length + 1 bytes can be emitted (if a pending closing quote is flushed before chunk[0]).
    const out = new Uint8Array(chunk.length + 1);
    let w = 0;

    for (let i = 0; i < chunk.length; i++) {
      const b = chunk[i] ?? 0;

      if (this.pendingCrOutsideQuotes) {
        this.pendingCrOutsideQuotes = false;
        if (b === 0x0a) {
          // Swallow the \n half of an unquoted \r\n (already emitted \n on \r).
          continue;
        }
      }

      if (this.pendingEscapeInQuotes) {
        this.pendingEscapeInQuotes = false;
        out[w++] = b;
        continue;
      }

      if (this.pendingQuoteInQuotes) {
        this.pendingQuoteInQuotes = false;
        if (b === this.quoteByte) {
          // Escaped doubled quote ("") inside quoted field.
          out[w++] = this.quoteByte;
          out[w++] = b;
          continue;
        }
        // Previous quote closed the quoted field; emit it and fall through to handle `b` outside quotes.
        out[w++] = this.quoteByte;
        this.inQuotes = false;
        this.atFieldStart = false;
      }

      if (this.inQuotes) {
        if (this.escapeByte !== 0 && this.escapeByte !== this.quoteByte && b === this.escapeByte) {
          out[w++] = b;
          this.pendingEscapeInQuotes = true;
        } else if (this.quoteByte !== 0 && b === this.quoteByte) {
          if (this.escapeByte === this.quoteByte) {
            this.pendingQuoteInQuotes = true;
          } else {
            out[w++] = b;
            this.inQuotes = false;
            this.atFieldStart = false;
          }
        } else {
          out[w++] = b;
        }
        continue;
      }

      // Outside quotes
      if (this.quoteByte !== 0 && b === this.quoteByte && this.atFieldStart) {
        this.inQuotes = true;
        this.atFieldStart = false;
        out[w++] = b;
      } else if (b === this.delimByte) {
        this.atFieldStart = true;
        out[w++] = b;
      } else if (b === 0x0d) {
        out[w++] = 0x0a;
        this.atFieldStart = true;
        this.pendingCrOutsideQuotes = true;
      } else if (b === 0x0a) {
        out[w++] = 0x0a;
        this.atFieldStart = true;
      } else {
        // Keep `atFieldStart` true across leading horizontal whitespace before an opening quote.
        const isSpace = (b === 0x20 && this.delimByte !== 0x20) || (b === 0x09 && this.delimByte !== 0x09);
        if (!isSpace) {
          this.atFieldStart = false;
        }
        out[w++] = b;
      }
    }

    return out.slice(0, w);
  }

  flush(): Uint8Array<ArrayBuffer> {
    if (this.pendingQuoteInQuotes) {
      this.pendingQuoteInQuotes = false;
      this.inQuotes = false;
      this.atFieldStart = false;
      return new Uint8Array([this.quoteByte]);
    }
    return new Uint8Array(0);
  }
}

export function normalizeMixedCsvLineEndingsBytes(
  utf8Bytes: Uint8Array,
  options?: MixedEolNormalizeOptions,
): Uint8Array<ArrayBuffer> {
  const normalizer = new MixedCsvEolChunkNormalizer(options);
  const body = normalizer.processChunk(utf8Bytes);
  const tail = normalizer.flush();
  if (tail.byteLength === 0) return body;
  const combined = new Uint8Array(body.byteLength + tail.byteLength);
  combined.set(body, 0);
  combined.set(tail, body.byteLength);
  return combined;
}

export function normalizeMixedCsvLineEndingsStream(
  source: ReadableStream<Uint8Array<ArrayBuffer>>,
  options?: MixedEolNormalizeOptions,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const normalizer = new MixedCsvEolChunkNormalizer(options);
  const reader = source.getReader();

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          const tail = normalizer.flush();
          if (tail.byteLength > 0) controller.enqueue(tail);
          controller.close();
          return;
        }
        const processed = normalizer.processChunk(value);
        if (processed.byteLength > 0) {
          controller.enqueue(processed);
          return;
        }
      }
    },
    async cancel() {
      await reader.cancel().catch(() => undefined);
    },
  });
}
