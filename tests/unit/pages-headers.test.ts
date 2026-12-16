import { describe, expect, it } from 'vitest';
import {
  HeadersFileError,
  headersForPath,
  MAX_LINE_LENGTH,
  matchesPattern,
  parseCsp,
  parseHeadersFile,
} from '../../scripts/lib/pages-headers.ts';

const SAMPLE = `# comment
/*
  X-Frame-Options: DENY
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable
  ! X-Frame-Options

/users/:id
  X-Robots-Tag: noindex
`;

describe('parseHeadersFile', () => {
  it('parses rules, headers and removals and ignores comments and blank lines', () => {
    expect(parseHeadersFile(SAMPLE)).toEqual([
      {
        pattern: '/*',
        set: [
          ['X-Frame-Options', 'DENY'],
          ['Cache-Control', 'no-cache'],
        ],
        remove: [],
      },
      {
        pattern: '/assets/*',
        set: [['Cache-Control', 'public, max-age=31536000, immutable']],
        remove: ['x-frame-options'],
      },
      { pattern: '/users/:id', set: [['X-Robots-Tag', 'noindex']], remove: [] },
    ]);
  });

  it('keeps colons inside header values', () => {
    const [rule] = parseHeadersFile("/*\n  Content-Security-Policy: connect-src 'self' https://a.example:8443/");
    expect(rule?.set).toEqual([['Content-Security-Policy', "connect-src 'self' https://a.example:8443/"]]);
  });

  it('handles CRLF line endings', () => {
    expect(parseHeadersFile('/*\r\n  A: 1\r\n')).toEqual([{ pattern: '/*', set: [['A', '1']], remove: [] }]);
  });

  it('rejects a header before any path, a path without a leading slash, and a line without a colon', () => {
    expect(() => parseHeadersFile('  A: 1')).toThrow(HeadersFileError);
    expect(() => parseHeadersFile('assets/*\n  A: 1')).toThrow(/line 1/);
    expect(() => parseHeadersFile('/*\n  not a header')).toThrow(/line 2/);
  });

  it('enforces the Pages limits on line length and rule count', () => {
    expect(() => parseHeadersFile(`/*\n  A: ${'x'.repeat(MAX_LINE_LENGTH)}`)).toThrow(/longer than 2000/);
    const tooMany = Array.from({ length: 101 }, (_, i) => `/p${i}\n  A: 1`).join('\n');
    expect(() => parseHeadersFile(tooMany)).toThrow(/more than 100 rules/);
  });
});

describe('matchesPattern', () => {
  it.each([
    ['/*', '/', true],
    ['/*', '/library/x', true],
    ['/assets/*', '/assets/index-abc.js', true],
    ['/assets/*', '/assetsx/a.js', false],
    ['/sw.js', '/sw.js', true],
    ['/sw.js', '/swxjs', false],
    ['/users/:id', '/users/42', true],
    ['/users/:id', '/users/42/edit', false],
  ])('%s against %s is %s', (pattern, path, expected) => {
    expect(matchesPattern(pattern, path)).toBe(expected);
  });
});

describe('headersForPath', () => {
  const rules = parseHeadersFile(SAMPLE);

  it('applies every matching rule and joins repeated headers with a comma, as Pages does', () => {
    const headers = headersForPath(rules, '/assets/app.js');
    expect(headers.get('cache-control')).toBe('no-cache, public, max-age=31536000, immutable');
  });

  it('removes headers detached with "!"', () => {
    expect(headersForPath(rules, '/assets/app.js').has('x-frame-options')).toBe(false);
    expect(headersForPath(rules, '/library').get('x-frame-options')).toBe('DENY');
  });
});

describe('parseCsp', () => {
  it('splits directives and sources', () => {
    const csp = parseCsp("default-src 'self'; script-src 'self' 'wasm-unsafe-eval';  ");
    expect(csp.get('default-src')).toEqual(["'self'"]);
    expect(csp.get('script-src')).toEqual(["'self'", "'wasm-unsafe-eval'"]);
    expect(csp.size).toBe(2);
  });
});
