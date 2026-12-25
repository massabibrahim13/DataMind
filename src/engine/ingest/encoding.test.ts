import { describe, expect, it } from 'vitest';
import {
  decodeSampleBytes,
  detectEncoding,
  normalizeMixedCsvLineEndingsBytes,
  normalizeMixedCsvLineEndingsStream,
  transcodeFileToUtf8Stream,
} from './encoding';

describe('encoding detection and transcoding', () => {
  it('detects UTF-8 with and without BOM', () => {
    const enc = new TextEncoder();
    const plain = enc.encode('city,price\nZürich,10.5\n');
    expect(detectEncoding(plain)).toMatchObject({ encoding: 'utf-8', confidence: 'high', bom: 'none', bomLength: 0 });

    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...plain]);
    expect(detectEncoding(withBom)).toMatchObject({
      encoding: 'utf-8',
      confidence: 'high',
      bom: 'utf-8',
      bomLength: 3,
    });
    expect(decodeSampleBytes(withBom, 'utf-8').startsWith('city,price')).toBe(true);
  });

  it('detects UTF-16LE with BOM and decodes text', () => {
    const text = 'a,b\n1,2\n';
    const buf = new Uint8Array(2 + text.length * 2);
    buf[0] = 0xff;
    buf[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      buf[2 + i * 2] = text.charCodeAt(i);
      buf[2 + i * 2 + 1] = 0;
    }
    expect(detectEncoding(buf)).toMatchObject({ encoding: 'utf-16le', confidence: 'high', bom: 'utf-16le' });
    expect(decodeSampleBytes(buf, 'utf-16le')).toBe(text);
  });

  it('detects Windows-1252 when 0x80-0x9F printable punctuation/euro appears', () => {
    // "price\n€12" in Windows-1252 (0x80 = Euro sign, invalid UTF-8 and unused C1 in ISO-8859-1)
    const win1252 = new Uint8Array([0x70, 0x72, 0x69, 0x63, 0x65, 0x0a, 0x80, 0x31, 0x32]);
    const res = detectEncoding(win1252);
    expect(res.encoding).toBe('windows-1252');
    expect(res.confidence).toBe('high');
    expect(decodeSampleBytes(win1252, 'windows-1252')).toBe('price\n€12');
  });

  it('flags ambiguous 0xA0-0xFF single-byte files with low confidence', () => {
    // "café" in ISO-8859-1 / Windows-1252 (0xE9 = é)
    const latin = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]);
    const res = detectEncoding(latin);
    expect(res.confidence).toBe('low');
    expect(decodeSampleBytes(latin, 'iso-8859-1')).toBe('café\n');
  });

  it('transcodes UTF-16LE Blob to UTF-8 stream stripping BOM', async () => {
    const text = 'name,note\nAlice,Café\n';
    const utf16 = new Uint8Array(2 + text.length * 2);
    utf16[0] = 0xff;
    utf16[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      utf16[2 + i * 2] = code & 0xff;
      utf16[2 + i * 2 + 1] = code >> 8;
    }

    const stream = await transcodeFileToUtf8Stream(new Blob([utf16]), 'utf-16le');
    const chunks: Uint8Array[] = [];
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
    }
    const merged = new TextDecoder('utf-8').decode(Buffer.concat(chunks));
    expect(merged).toBe(text);
  });

  it('normalizes mixed unquoted CRLF/CR/LF terminators identically across 1-byte stream chunks while preserving quoted CRLF', async () => {
    const raw =
      'id,note,val\r\n' + '1,"line1\r\n""quoted""\rline3",10\n' + '2,plain_cr,20\r' + '3, "leading_space\r\nq",30\r\n';
    const expected =
      'id,note,val\n' + '1,"line1\r\n""quoted""\rline3",10\n' + '2,plain_cr,20\n' + '3, "leading_space\r\nq",30\n';

    const enc = new TextEncoder();
    const rawBytes = enc.encode(raw);
    const syncOut = new TextDecoder('utf-8').decode(normalizeMixedCsvLineEndingsBytes(rawBytes));
    expect(syncOut).toBe(expected);

    // Feed 1 byte per chunk to verify every pendingCr / pendingQuote state transition across chunk boundaries
    const oneByteStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        for (let i = 0; i < rawBytes.length; i++) {
          controller.enqueue(new Uint8Array([rawBytes[i] ?? 0]));
        }
        controller.close();
      },
    });
    const normStream = normalizeMixedCsvLineEndingsStream(oneByteStream, {
      delimiter: ',',
      quote: '"',
      escape: '"',
    });
    const outChunks: Uint8Array[] = [];
    const reader = normStream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      outChunks.push(value);
    }
    const streamOut = new TextDecoder('utf-8').decode(Buffer.concat(outChunks));
    expect(streamOut).toBe(expected);
  });
});
