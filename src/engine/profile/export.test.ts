import { describe, expect, it } from 'vitest';
import {
  escapeCsvCell,
  escapeHtml,
  escapeMarkdownCell,
  exportProfileReportCsv,
  exportProfileReportHtml,
  exportProfileReportJson,
  exportProfileReportMarkdown,
} from './export';
import type { ProfileReport } from './specs';

const sampleReport: ProfileReport = {
  schemaVersion: 1,
  id: 'prof_test_1',
  status: 'completed',
  datasetId: 'ds_1',
  datasetName: '=CMD|<script>alert(1)</script>',
  versionId: 'v_1',
  versionSeq: 1,
  rowChecksum: { format: 'dm-rowsha256-v1', sha256: 'a'.repeat(64) },
  source: { sourceId: 'src_1', fileName: 'inject.csv', sha256: 'b'.repeat(64) },
  asOfDate: '2026-12-29',
  config: {
    mode: 'auto',
    sampleTargetRows: 100_000,
    asOfDate: '2026-12-29',
    keyChecks: [['id']],
    batchSize: 25,
    maxExamplesPerIssue: 5,
    enableFuzzyCategorySuggestions: true,
  },
  sampling: {
    mode: 'sampled',
    datasetRows: 2_000_000,
    sampleSize: 100_000,
    samplingFraction: 0.05,
    strategy: 'deterministic_rowid_stride',
    stride: 20,
    exactLinearMetrics: true,
    approximateDistinct: true,
    description: 'Sampled 100,000 of 2,000,000 rows via deterministic stride.',
  },
  summary: {
    totalRows: 2_000_000,
    totalColumns: 1,
    totalCells: 2_000_000,
    totalNullCells: 10,
    completenessPct: 99.9995,
    columnsWithNulls: 1,
    allNullColumns: 0,
    emptyRowCount: 0,
    exactDuplicateRowCount: 2,
    exactDuplicateGroupCount: 1,
    exactDuplicateInvolvedRows: 3,
    exactDuplicateStatus: 'exact',
    castFailureCount: 0,
    rejectCount: 0,
    issueCountsBySeverity: { high: 1, medium: 0, low: 0, info: 0 },
    totalIssues: 1,
    affectedColumnCount: 1,
  },
  columns: [
    {
      name: '+formula_col',
      originalHeader: '+formula_col',
      type: 'text',
      sqlType: 'VARCHAR',
      role: 'dimension',
      totalRows: 2_000_000,
      nonNullCount: 1_999_990,
      nullCount: 10,
      nullPct: 0.0005,
      emptyStringCount: 0,
      whitespaceOnlyCount: 0,
      distinctCount: 5,
      uniquenessPct: 0.00025,
      distinctIsApproximate: true,
      distinctMethod: 'hll_approx',
      castFailureCount: 0,
      numeric: null,
      text: {
        minLength: 2,
        maxLength: 25,
        avgLength: 10,
        leadingTrailingWhitespaceCount: 0,
        whitespaceIsSampled: true,
      },
      temporal: null,
      topValues: [{ value: '![x](https://evil.example/?d=1)', count: 50, pct: 0.05 }],
      otherCount: 99_950,
      topValuesAreSampled: true,
      sampleExamples: ['![x](https://evil.example/?d=1)'],
      identifierHint: { isLikelyIdentifier: false, reasons: [] },
    },
  ],
  issues: [
    {
      id: 'iss_1',
      kind: 'exact_duplicate_rows',
      category: 'uniqueness',
      classification: 'quality_issue',
      severity: 'high',
      title: 'Exact duplicate rows (2 extra)',
      description: 'Found 1 duplicate group.',
      caveat: 'Verify line items.',
      columns: ['+formula_col'],
      affectedRowCount: 2,
      affectedRowPct: 0.0001,
      affectedColumnCount: 1,
      isApproximate: false,
      evaluationScope: 'full_dataset',
      sampleSize: 2_000_000,
      method: { name: 'hash_prefilter_then_exact_equality_group', params: {} },
      examples: [
        {
          rowId: 1,
          srcRef: 'line 2',
          value: '=HYPERLINK("https://evil.example","click")',
          detail: '<img src=x onerror=alert(1)>',
        },
      ],
    },
  ],
  keyCheckResults: [],
  evidenceId: 'ev_1',
  durationMs: 120,
  createdAt: '2026-12-29T12:00:00.000Z',
  engine: { app: '0.0.0', duckdb: '1.4.3' },
};

describe('Quality Report exporters (JSON, CSV, Markdown, HTML)', () => {
  it('escapes formula injection prefixes in CSV and untrusted markup in HTML and Markdown', () => {
    expect(escapeCsvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('@cmd')).toBe("'@cmd");
    expect(escapeHtml('<script>x</script>')).toBe('&lt;script&gt;x&lt;/script&gt;');
    expect(escapeMarkdownCell('![img](https://evil.example)')).not.toContain('![');
  });

  it('produces valid JSON preserving metadata, asOfDate, sampling, and exact/approximate flags', () => {
    const raw = exportProfileReportJson(sampleReport);
    const parsed = JSON.parse(raw);
    expect(parsed.exportFormat).toBe('datamind-quality-report-json');
    expect(parsed.report.asOfDate).toBe('2026-12-29');
    expect(parsed.report.sampling.approximateDistinct).toBe(true);
    expect(parsed.report.columns[0].distinctIsApproximate).toBe(true);
    expect(raw).not.toContain('\u2014');
  });

  it('neutralizes spreadsheet formula prefixes in exported CSV and includes metadata + findings', () => {
    const csv = exportProfileReportCsv(sampleReport);
    expect(csv).toContain("'=CMD|<script>alert(1)</script>");
    expect(csv).toContain("'+formula_col");
    expect(csv).toContain('as_of_date,2026-12-29');
    expect(csv).toContain('approximate_distinct,true');
    expect(csv).not.toContain('\u2014');
  });

  it('escapes HTML tags and Markdown image payloads in HTML and Markdown exports with zero scripts or em dashes', () => {
    const html = exportProfileReportHtml(sampleReport);
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<img ');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('2026-12-29');
    expect(html).toContain('approx. HLL');
    expect(html).not.toContain('\u2014');

    const md = exportProfileReportMarkdown(sampleReport);
    expect(md).not.toContain('<script>');
    expect(md).not.toContain('![x](https://evil.example');
    expect(md).toContain('!\\[x\\]');
    expect(md).toContain('2026-12-29');
    expect(md).not.toContain('\u2014');
  });
});
