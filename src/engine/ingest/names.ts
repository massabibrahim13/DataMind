// Column name normalization and deduplication while preserving original headers (FR-ING-007).
// Framework-free: no React or DOM imports.

export interface NormalizedColumnName {
  readonly originalHeader: string;
  readonly name: string;
}

export function cleanHeaderText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim();
}

export function normalizeColumnNames(rawHeaders: readonly string[]): NormalizedColumnName[] {
  const used = new Map<string, number>();
  const out: NormalizedColumnName[] = [];

  for (let i = 0; i < rawHeaders.length; i++) {
    const originalHeader = rawHeaders[i] ?? '';
    const cleaned = cleanHeaderText(originalHeader);
    const base = cleaned.length > 0 ? cleaned : `column_${i + 1}`;
    const key = base.toLowerCase();

    if (!used.has(key)) {
      used.set(key, 1);
      out.push({ originalHeader, name: base });
      continue;
    }

    let suffix = (used.get(key) ?? 1) + 1;
    let candidate = `${base}_${suffix}`;
    while (used.has(candidate.toLowerCase())) {
      suffix += 1;
      candidate = `${base}_${suffix}`;
    }
    used.set(key, suffix);
    used.set(candidate.toLowerCase(), 1);
    out.push({ originalHeader, name: candidate });
  }

  return out;
}

export function suggestDatasetName(fileName: string, sheetName?: string): string {
  const dot = fileName.lastIndexOf('.');
  const stem = (dot > 0 ? fileName.slice(0, dot) : fileName).replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const base = stem.length > 0 ? stem : 'dataset';
  if (sheetName && sheetName.trim().length > 0) {
    return `${base} - ${sheetName.trim()}`;
  }
  return base;
}
