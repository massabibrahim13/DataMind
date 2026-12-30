// Deterministic, injection-safe Quality Report exporters: JSON, CSV, Markdown, and standalone HTML.
// Framework-free (FR-DQ-004, NFR-SEC-002, NFR-SEC-007). Zero em dashes (U+2014).
import type { EvidenceRecord } from '../evidence/schema';
import type { ColumnProfile, ProfileReport, QualityIssue } from './specs';

const FORMULA_INJECTION_PREFIX = /^[=+\-@\t\r]/;

/** Escapes CSV cells and neutralizes spreadsheet formula injection (FR-CLN-008 / NFR-SEC-007). */
export function escapeCsvCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  let str = String(value);
  if (FORMULA_INJECTION_PREFIX.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

/** Escapes HTML special characters so untrusted dataset headers and values render strictly as text (NFR-SEC-002). */
export function escapeHtml(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escapes Markdown table cells and neutralizes raw HTML tags and image/link exfiltration syntax. */
export function escapeMarkdownCell(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('|', '\\|')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]')
    .replaceAll('\r', ' ')
    .replaceAll('\n', ' ');
}

function fmtPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return `${v.toFixed(2)}%`;
}

function fmtNum(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return 'n/a';
  return Number.isInteger(v) ? v.toLocaleString('en-US') : v.toFixed(4);
}

/** Exports the full structured report, profiling config, metrics, findings, and optional evidence as JSON. */
export function exportProfileReportJson(report: ProfileReport, evidence?: EvidenceRecord | null): string {
  const payload = {
    exportFormat: 'datamind-quality-report-json',
    exportVersion: 1,
    report,
    ...(evidence ? { evidence } : {}),
  };
  return `${JSON.stringify(payload, null, 2)}\n`;
}

/**
 * Exports a formula-safe CSV combining report metadata header rows, column-level metrics,
 * and detected findings with exact/approximate indicators.
 */
export function exportProfileReportCsv(report: ProfileReport): string {
  const lines: string[] = [];
  const pushRow = (cells: ReadonlyArray<string | number | boolean | null | undefined>) => {
    lines.push(cells.map(escapeCsvCell).join(','));
  };

  // Section 1: Metadata
  pushRow(['section', 'key', 'value']);
  pushRow(['metadata', 'dataset_id', report.datasetId]);
  pushRow(['metadata', 'dataset_name', report.datasetName]);
  pushRow(['metadata', 'version_id', report.versionId]);
  pushRow(['metadata', 'version_seq', report.versionSeq]);
  pushRow(['metadata', 'row_checksum_format', report.rowChecksum.format]);
  pushRow(['metadata', 'row_checksum_sha256', report.rowChecksum.sha256]);
  pushRow(['metadata', 'source_file_name', report.source?.fileName ?? '']);
  pushRow(['metadata', 'source_sha256', report.source?.sha256 ?? '']);
  pushRow(['metadata', 'as_of_date', report.asOfDate]);
  pushRow(['metadata', 'created_at', report.createdAt]);
  pushRow(['metadata', 'profiling_mode', report.config.mode]);
  pushRow(['metadata', 'sampling_mode', report.sampling.mode]);
  pushRow(['metadata', 'sampling_strategy', report.sampling.strategy]);
  pushRow(['metadata', 'sample_size', report.sampling.sampleSize]);
  pushRow(['metadata', 'approximate_distinct', report.sampling.approximateDistinct]);
  pushRow(['metadata', 'total_rows', report.summary.totalRows]);
  pushRow(['metadata', 'total_columns', report.summary.totalColumns]);
  pushRow(['metadata', 'completeness_pct', report.summary.completenessPct.toFixed(2)]);
  pushRow(['metadata', 'empty_rows', report.summary.emptyRowCount]);
  pushRow(['metadata', 'exact_duplicate_extra_rows', report.summary.exactDuplicateRowCount]);
  pushRow(['metadata', 'exact_duplicate_status', report.summary.exactDuplicateStatus]);
  pushRow(['metadata', 'total_findings', report.summary.totalIssues]);
  lines.push('');

  // Section 2: Column profiles
  pushRow([
    'section',
    'column_name',
    'original_header',
    'type',
    'role',
    'total_rows',
    'non_null_count',
    'null_count',
    'null_pct',
    'empty_string_count',
    'distinct_count',
    'distinct_is_approximate',
    'uniqueness_pct',
    'cast_failure_count',
    'min',
    'max',
    'mean',
    'std_dev',
    'p25',
    'median',
    'p75',
    'iqr_outliers',
    'mad_outliers',
    'text_min_len',
    'text_max_len',
    'text_ws_count',
    'likely_identifier',
  ]);
  for (const col of report.columns) {
    pushRow([
      'column',
      col.name,
      col.originalHeader,
      col.type,
      col.role,
      col.totalRows,
      col.nonNullCount,
      col.nullCount,
      col.nullPct.toFixed(2),
      col.emptyStringCount ?? '',
      col.distinctCount,
      col.distinctIsApproximate,
      col.uniquenessPct === null ? '' : col.uniquenessPct.toFixed(2),
      col.castFailureCount,
      col.numeric?.min ?? col.temporal?.minDate ?? '',
      col.numeric?.max ?? col.temporal?.maxDate ?? '',
      col.numeric?.mean ?? '',
      col.numeric?.stdDev ?? '',
      col.numeric?.p25 ?? '',
      col.numeric?.median ?? '',
      col.numeric?.p75 ?? '',
      col.numeric?.outlierSummary?.iqrCount ?? '',
      col.numeric?.outlierSummary?.madCount ?? '',
      col.text?.minLength ?? '',
      col.text?.maxLength ?? '',
      col.text?.leadingTrailingWhitespaceCount ?? '',
      col.identifierHint.isLikelyIdentifier,
    ]);
  }
  lines.push('');

  // Section 3: Findings
  pushRow([
    'section',
    'issue_id',
    'severity',
    'classification',
    'kind',
    'columns',
    'title',
    'affected_rows',
    'affected_pct',
    'is_approximate',
    'evaluation_scope',
    'sample_size',
    'method',
    'description',
    'caveat',
  ]);
  for (const iss of report.issues) {
    pushRow([
      'finding',
      iss.id,
      iss.severity,
      iss.classification,
      iss.kind,
      iss.columns.join('; '),
      iss.title,
      iss.affectedRowCount,
      iss.affectedRowPct.toFixed(2),
      iss.isApproximate,
      iss.evaluationScope,
      iss.sampleSize,
      iss.method.name,
      iss.description,
      iss.caveat,
    ]);
  }

  return `${lines.join('\n')}\n`;
}

/** Exports a deterministic, injection-safe Markdown quality report (FR-DQ-004). */
export function exportProfileReportMarkdown(report: ProfileReport): string {
  const lines: string[] = [];
  lines.push(`# Data Quality Report: ${escapeMarkdownCell(report.datasetName)}`);
  lines.push('');
  lines.push('## Provenance and configuration');
  lines.push('');
  lines.push(`- **Dataset:** ${escapeMarkdownCell(report.datasetName)} (\`${escapeMarkdownCell(report.datasetId)}\`)`);
  lines.push(`- **Version:** v${report.versionSeq} (\`${escapeMarkdownCell(report.versionId)}\`)`);
  lines.push(`- **Row checksum (${report.rowChecksum.format}):** \`${escapeMarkdownCell(report.rowChecksum.sha256)}\``);
  if (report.source) {
    lines.push(
      `- **Source file:** ${escapeMarkdownCell(report.source.fileName)} (SHA-256 \`${escapeMarkdownCell(report.source.sha256)}\`)`,
    );
  }
  lines.push(`- **As-of date for temporal checks:** \`${report.asOfDate}\``);
  lines.push(`- **Generated at:** \`${report.createdAt}\` (DuckDB ${escapeMarkdownCell(report.engine.duckdb)})`);
  lines.push(`- **Sampling and precision:** ${escapeMarkdownCell(report.sampling.description)}`);
  lines.push('');

  lines.push('## Dataset summary');
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('|---|---|');
  lines.push(`| Rows | ${report.summary.totalRows.toLocaleString('en-US')} |`);
  lines.push(`| Columns | ${report.summary.totalColumns.toLocaleString('en-US')} |`);
  lines.push(
    `| Non-null completeness | ${fmtPct(report.summary.completenessPct)} (${report.summary.totalNullCells.toLocaleString('en-US')} null cells) |`,
  );
  lines.push(`| Empty rows | ${report.summary.emptyRowCount.toLocaleString('en-US')} |`);
  lines.push(`| All-null columns | ${report.summary.allNullColumns.toLocaleString('en-US')} |`);
  lines.push(
    `| Exact duplicate rows (extra) | ${report.summary.exactDuplicateRowCount.toLocaleString('en-US')} (${report.summary.exactDuplicateGroupCount.toLocaleString('en-US')} groups, status: ${report.summary.exactDuplicateStatus}) |`,
  );
  lines.push(`| Import cast failures | ${report.summary.castFailureCount.toLocaleString('en-US')} |`);
  lines.push(
    `| Findings by severity | High: ${report.summary.issueCountsBySeverity.high}, Medium: ${report.summary.issueCountsBySeverity.medium}, Low: ${report.summary.issueCountsBySeverity.low}, Info: ${report.summary.issueCountsBySeverity.info} |`,
  );
  lines.push('');

  lines.push(`## Findings (${report.issues.length})`);
  lines.push('');
  if (report.issues.length === 0) {
    lines.push('No data quality findings or advisory hints were triggered for this version.');
    lines.push('');
  } else {
    for (const iss of report.issues) {
      lines.push(`### [${iss.severity.toUpperCase()}] ${escapeMarkdownCell(iss.title)}`);
      lines.push('');
      lines.push(`- **Classification:** ${iss.classification.replaceAll('_', ' ')}`);
      lines.push(
        `- **Affected:** ${iss.affectedRowCount.toLocaleString('en-US')} rows (${fmtPct(iss.affectedRowPct)}), ${iss.affectedColumnCount} column(s)${iss.columns.length > 0 ? `: ${iss.columns.map(escapeMarkdownCell).join(', ')}` : ''}`,
      );
      lines.push(
        `- **Scope:** ${iss.evaluationScope.replaceAll('_', ' ')} (${iss.isApproximate ? 'approximate/sampled' : 'exact'}, n = ${iss.sampleSize.toLocaleString('en-US')}) via \`${escapeMarkdownCell(iss.method.name)}\``,
      );
      lines.push(`- **Summary:** ${escapeMarkdownCell(iss.description)}`);
      lines.push(`- **Limitation:** ${escapeMarkdownCell(iss.caveat)}`);
      if (iss.examples.length > 0) {
        lines.push('- **Examples:**');
        for (const ex of iss.examples) {
          const ref = ex.srcRef ? `[${escapeMarkdownCell(ex.srcRef)}] ` : '';
          const val = ex.value === null ? 'NULL' : `\`${escapeMarkdownCell(ex.value)}\``;
          lines.push(`  - ${ref}${val}: ${escapeMarkdownCell(ex.detail)}`);
        }
      }
      lines.push('');
    }
  }

  lines.push(`## Column profiles (${report.columns.length})`);
  lines.push('');
  lines.push('| Column | Type | Role | Nulls | Distinct | Summary |');
  lines.push('|---|---|---|---|---|---|');
  for (const col of report.columns) {
    const distinctLabel = `${col.distinctCount.toLocaleString('en-US')}${col.distinctIsApproximate ? ' (approx. HLL)' : ''}`;
    const summaryText = summarizeColumnPlain(col);
    lines.push(
      `| \`${escapeMarkdownCell(col.name)}\` | ${col.type} | ${col.role} | ${col.nullCount.toLocaleString('en-US')} (${fmtPct(col.nullPct)}) | ${distinctLabel} | ${escapeMarkdownCell(summaryText)} |`,
    );
  }
  lines.push('');

  return `${lines.join('\n')}`;
}

function summarizeColumnPlain(col: ColumnProfile): string {
  if (col.nonNullCount === 0) return 'All values null';
  if (col.numeric) {
    return `min ${col.numeric.min ?? 'n/a'}, median ${fmtNum(col.numeric.median)}, max ${col.numeric.max ?? 'n/a'}`;
  }
  if (col.temporal) {
    return `${col.temporal.minDate ?? 'n/a'} to ${col.temporal.maxDate ?? 'n/a'} (${col.temporal.spanDays ?? 0}d)`;
  }
  if (col.text) {
    return `len ${col.text.minLength ?? 0}..${col.text.maxLength ?? 0}, top: ${col.topValues[0]?.value ?? 'n/a'}`;
  }
  return col.topValues
    .map((t) => `${t.value} (${t.count})`)
    .slice(0, 3)
    .join(', ');
}

function renderIssueHtml(iss: QualityIssue): string {
  const examplesHtml =
    iss.examples.length === 0
      ? ''
      : `<ul>${iss.examples
          .map((ex) => {
            const ref = ex.srcRef ? `<code>${escapeHtml(ex.srcRef)}</code> ` : '';
            const val = ex.value === null ? '<em>NULL</em>' : `<code>${escapeHtml(ex.value)}</code>`;
            return `<li>${ref}${val}: ${escapeHtml(ex.detail)}</li>`;
          })
          .join('')}</ul>`;

  return `<article class="issue sev-${escapeHtml(iss.severity)}">
    <h3><span class="badge">${escapeHtml(iss.severity.toUpperCase())}</span> ${escapeHtml(iss.title)}</h3>
    <p>${escapeHtml(iss.description)}</p>
    <p class="meta">Classification: ${escapeHtml(iss.classification.replaceAll('_', ' '))} | Affected: ${iss.affectedRowCount.toLocaleString('en-US')} rows (${fmtPct(iss.affectedRowPct)}) | Scope: ${escapeHtml(iss.evaluationScope.replaceAll('_', ' '))} (${iss.isApproximate ? 'approximate/sampled' : 'exact'}, n = ${iss.sampleSize.toLocaleString('en-US')}) | Method: <code>${escapeHtml(iss.method.name)}</code></p>
    <p class="caveat">Limitation: ${escapeHtml(iss.caveat)}</p>
    ${examplesHtml}
  </article>`;
}

/**
 * Exports a self-contained, CSP-safe static HTML quality report (zero `<script>` tags,
 * every untrusted dataset string strictly HTML-escaped; FR-DQ-004, NFR-SEC-002).
 */
export function exportProfileReportHtml(report: ProfileReport): string {
  const issuesHtml =
    report.issues.length === 0
      ? '<p>No data quality findings or advisory hints were triggered for this version.</p>'
      : report.issues.map(renderIssueHtml).join('\n');

  const columnsRowsHtml = report.columns
    .map((col) => {
      const distinctText = `${col.distinctCount.toLocaleString('en-US')}${col.distinctIsApproximate ? ' (approx. HLL)' : ''}`;
      return `<tr>
        <td><code>${escapeHtml(col.name)}</code></td>
        <td>${escapeHtml(col.type)}</td>
        <td>${escapeHtml(col.role)}</td>
        <td class="num">${col.nullCount.toLocaleString('en-US')} (${fmtPct(col.nullPct)})</td>
        <td class="num">${escapeHtml(distinctText)}</td>
        <td class="num">${col.castFailureCount.toLocaleString('en-US')}</td>
        <td>${escapeHtml(summarizeColumnPlain(col))}</td>
      </tr>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Data Quality Report: ${escapeHtml(report.datasetName)}</title>
  <style>
    body { font-family: system-ui, -apple-system, Segoe UI, sans-serif; color: #18181b; background: #ffffff; margin: 24px auto; max-width: 960px; padding: 0 16px; line-height: 1.5; font-size: 14px; }
    h1 { font-size: 22px; margin-bottom: 8px; }
    h2 { font-size: 16px; margin-top: 28px; border-bottom: 1px solid #e4e4e7; padding-bottom: 6px; }
    h3 { font-size: 14px; margin: 0 0 6px 0; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; background: #f4f4f5; padding: 1px 4px; border-radius: 4px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 13px; }
    th, td { border: 1px solid #e4e4e7; padding: 6px 8px; text-align: left; vertical-align: top; }
    th { background: #f4f4f5; font-weight: 600; }
    .num { text-align: right; font-variant-numeric: tabular-nums; }
    .meta-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 8px 16px; background: #fafafa; border: 1px solid #e4e4e7; border-radius: 8px; padding: 12px; }
    .issue { border: 1px solid #e4e4e7; border-left: 4px solid #006869; border-radius: 6px; padding: 12px; margin-bottom: 12px; }
    .sev-high { border-left-color: #dc2626; }
    .sev-medium { border-left-color: #b45309; }
    .sev-low { border-left-color: #006869; }
    .sev-info { border-left-color: #0369a1; }
    .badge { display: inline-block; font-size: 11px; font-weight: 600; padding: 1px 6px; border-radius: 4px; background: #f4f4f5; margin-right: 6px; }
    .meta, .caveat { color: #52525b; font-size: 12px; margin: 4px 0; }
  </style>
</head>
<body>
  <h1>Data Quality Report: ${escapeHtml(report.datasetName)}</h1>
  <div class="meta-grid">
    <div><strong>Version:</strong> v${report.versionSeq} (<code>${escapeHtml(report.versionId)}</code>)</div>
    <div><strong>Row checksum:</strong> <code>${escapeHtml(report.rowChecksum.sha256)}</code></div>
    <div><strong>As-of date:</strong> <code>${escapeHtml(report.asOfDate)}</code></div>
    <div><strong>Generated:</strong> <code>${escapeHtml(report.createdAt)}</code></div>
    <div><strong>Rows x Columns:</strong> ${report.summary.totalRows.toLocaleString('en-US')} x ${report.summary.totalColumns}</div>
    <div><strong>Completeness:</strong> ${fmtPct(report.summary.completenessPct)}</div>
    <div><strong>Exact duplicates (extra):</strong> ${report.summary.exactDuplicateRowCount.toLocaleString('en-US')} (${escapeHtml(report.summary.exactDuplicateStatus)})</div>
    <div><strong>Sampling:</strong> ${escapeHtml(report.sampling.description)}</div>
  </div>
  <h2>Findings (${report.issues.length})</h2>
  ${issuesHtml}
  <h2>Column profiles (${report.columns.length})</h2>
  <table>
    <thead>
      <tr><th>Column</th><th>Type</th><th>Role</th><th class="num">Nulls</th><th class="num">Distinct</th><th class="num">Cast failures</th><th>Summary</th></tr>
    </thead>
    <tbody>
      ${columnsRowsHtml}
    </tbody>
  </table>
</body>
</html>
`;
}
