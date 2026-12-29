import { describe, expect, it } from 'vitest';
import { detectCsvDialect, estimateTotalCsvRows, parseDelimitedSample } from './csv-dialect';

describe('CSV dialect and header detection', () => {
  it('detects semicolon delimiter and title banner rows above header', () => {
    const csv = [
      'Quarterly Export Report (Internal)',
      '',
      'id;region;revenue',
      '1;North;120.50',
      '2;South;99.00',
      '3;West;215.75',
    ].join('\r\n');

    const { dialect, sample } = detectCsvDialect(csv);
    expect(dialect.delimiter).toBe(';');
    expect(dialect.delimiterConfidence).toBe('high');
    expect(dialect.hasHeader).toBe(true);
    expect(dialect.headerRowIndex).toBe(2);
    expect(dialect.leadingSkipRows).toBe(2);
    expect(dialect.lineEnding).toBe('crlf');
    expect(sample.rows[2]).toEqual(['id', 'region', 'revenue']);
  });

  it('handles quoted delimiters, escaped quotes, and multiline fields', () => {
    const csv = ['id,comment,amount', '1,"Hello, ""world""",10', '2,"Line 1\nLine 2",20', '3,"Simple",30'].join('\n');

    const { dialect, sample } = detectCsvDialect(csv);
    expect(dialect.delimiter).toBe(',');
    expect(sample.hasMultilineQuotes).toBe(true);
    expect(sample.unterminatedQuote).toBe(false);
    expect(sample.rows).toHaveLength(4);
    expect(sample.rows[1]?.[1]).toBe('Hello, "world"');
    expect(sample.rows[2]?.[1]).toBe('Line 1\nLine 2');
  });

  it('detects tab and pipe delimiters cleanly', () => {
    const tsv = 'a\tb\tc\n1\t2\t3\n4\t5\t6\n';
    expect(detectCsvDialect(tsv).dialect.delimiter).toBe('\t');

    const pipe = 'a|b|c\n1|2|3\n4|5|6\n';
    expect(detectCsvDialect(pipe).dialect.delimiter).toBe('|');
  });

  it('detects headerless numeric CSV files', () => {
    const noHeader = '101,2024-01-01,45.20\n102,2024-01-02,19.80\n103,2024-01-03,80.00\n';
    const { dialect } = detectCsvDialect(noHeader);
    expect(dialect.hasHeader).toBe(false);
    expect(dialect.headerRowIndex).toBe(0);
  });

  it('tracks consumedChars accurately when maxRecords stops early', () => {
    const lines = Array.from({ length: 100 }, (_, i) => `row_${i},value_${i}`).join('\n');
    const parsed = parseDelimitedSample(lines, ',', '"', 10);
    expect(parsed.rows).toHaveLength(10);
    expect(parsed.consumedChars).toBeLessThan(lines.length);
    const est = estimateTotalCsvRows(lines.length, parsed.consumedChars, parsed.rows.length);
    expect(est).toBeGreaterThanOrEqual(85);
    expect(est).toBeLessThanOrEqual(115);
  });
});
