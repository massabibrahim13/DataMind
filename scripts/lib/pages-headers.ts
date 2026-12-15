// Parser and matcher for Cloudflare Pages `_headers` files, used by the local dist server and the tests.
// Supported: path rules with `*` splats and `:placeholder` segments, `Name: value` lines, `! Name` removals and
// `#` comments. Like Pages, every matching rule applies, and a header set by several rules is joined with ", ".
// Limits: 100 rules and 2,000 characters per line (ARCHITECTURE §10.1).

export interface HeaderRule {
  readonly pattern: string;
  readonly set: ReadonlyArray<readonly [name: string, value: string]>;
  readonly remove: readonly string[];
}

export const MAX_RULES = 100;
export const MAX_LINE_LENGTH = 2_000;

export class HeadersFileError extends Error {
  constructor(line: number, message: string) {
    super(`_headers line ${line}: ${message}`);
    this.name = 'HeadersFileError';
  }
}

export function parseHeadersFile(text: string): HeaderRule[] {
  const rules: Array<{ pattern: string; set: Array<[string, string]>; remove: string[] }> = [];
  const lines = text.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const lineNo = index + 1;
    if (raw.length > MAX_LINE_LENGTH) throw new HeadersFileError(lineNo, `longer than ${MAX_LINE_LENGTH} characters`);
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const indented = /^\s/.test(raw);
    if (!indented) {
      if (!line.startsWith('/')) throw new HeadersFileError(lineNo, `expected a path starting with "/", got "${line}"`);
      rules.push({ pattern: line, set: [], remove: [] });
      if (rules.length > MAX_RULES) throw new HeadersFileError(lineNo, `more than ${MAX_RULES} rules`);
      continue;
    }
    const rule = rules.at(-1);
    if (!rule) throw new HeadersFileError(lineNo, 'header line before any path');
    if (line.startsWith('!')) {
      rule.remove.push(line.slice(1).trim().toLowerCase());
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) throw new HeadersFileError(lineNo, `expected "Name: value", got "${line}"`);
    rule.set.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
  }
  return rules;
}

function patternToRegExp(pattern: string): RegExp {
  let source = '';
  for (const part of pattern.split(/(\*|:[A-Za-z]\w*)/)) {
    if (part === '*') source += '.*';
    else if (part.startsWith(':')) source += '[^/]+';
    else source += part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

export function matchesPattern(pattern: string, pathname: string): boolean {
  return patternToRegExp(pattern).test(pathname);
}

/** Headers for a request path, as Pages would send them. Keys are lower-case. */
export function headersForPath(rules: readonly HeaderRule[], pathname: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rule of rules) {
    if (!matchesPattern(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.set) {
      const key = name.toLowerCase();
      const previous = out.get(key);
      out.set(key, previous === undefined ? value : `${previous}, ${value}`);
    }
    for (const name of rule.remove) out.delete(name);
  }
  return out;
}

/** Splits a CSP header value into directive name → source list. */
export function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const chunk of value.split(';')) {
    const [name, ...sources] = chunk.trim().split(/\s+/);
    if (name) directives.set(name.toLowerCase(), sources);
  }
  return directives;
}
