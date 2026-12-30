# DataMind M2: Dataset Quality Profiling

| | |
|---|---|
| Milestone | M2 (`feat/m2-data-quality`) |
| Date | 2026-12-29 |
| Requirements | `FR-DQ-001` .. `FR-DQ-006`, `NFR-PERF`, `NFR-SEC`, `NFR-A11Y`, `NFR-AI-001` |
| Related | [ARCHITECTURE](ARCHITECTURE.md) · [DATA_INTEGRITY](DATA_INTEGRITY.md) · [DECISIONS](DECISIONS.md) · [FEASIBILITY](FEASIBILITY.md) · [TESTING_STRATEGY](TESTING_STRATEGY.md) |

## 1. Architecture and Data Flow

Dataset Quality Profiling runs completely inside the user's browser against committed OPFS Parquet dataset versions via DuckDB-WASM. It never uploads dataset bytes and never modifies original source files (`src/*/original`) or committed version Parquet files (`v/{versionId}.parquet`).

1. **Framework-free engine (`src/engine/profile/` & `src/engine/evidence/`):**
   - [`src/engine/profile/specs.ts`](../src/engine/profile/specs.ts): Versioned Zod schemas (`ProfileConfigSchema`, `ProfileReportSchema`, `ColumnProfileSchema`, `QualityIssueSchema`, `SamplingInfoSchema`, `KeyCheckResultSchema`) and deterministic sampling resolution (`resolveSamplingPlan`).
   - [`src/engine/evidence/schema.ts`](../src/engine/evidence/schema.ts): Versioned `EvidenceRecordSchema` (`DATA_INTEGRITY` §9) enforcing invariant I6 (`used <= afterFilters <= datasetRows`).
   - [`src/engine/profile/sql-builders.ts`](../src/engine/profile/sql-builders.ts): Parameterized read-only SQL generators with identifier/literal escaping and column batching capped at `<= 25` columns per query (`MAX_PROFILE_BATCH_SIZE = 25`).
   - [`src/engine/profile/detectors.ts`](../src/engine/profile/detectors.ts): Pure TypeScript helpers for Freedman-Diaconis histogram binning, likely-identifier scoring, whitespace visualization, and deterministic severity sorting.
   - [`src/engine/profile/profiler.ts`](../src/engine/profile/profiler.ts): Staged execution engine (`profileRelation`, `runAndSaveDatasetProfile`) with DuckDB OPFS serialization (`runWithDuckDbLock`), `AbortSignal` cancellation checks between stages/batches, memory-guard fallback for exact duplicates, and atomic Dexie persistence.
   - [`src/engine/profile/export.ts`](../src/engine/profile/export.ts): Deterministic, injection-safe JSON, formula-safe CSV, Markdown, and standalone CSP-safe HTML exporters.
2. **Persistence (`Dexie v2` in [`src/engine/storage/db.ts`](../src/engine/storage/db.ts) & [`commit.ts`](../src/engine/storage/commit.ts)):**
   - Schema `version(2)` adds `profiles` (`id, datasetId, versionId, [datasetId+versionId], createdAt`) and `evidence` (`id, datasetId, versionId, kind, createdAt`) without breaking M1 `version(1)` stores.
   - Completed reports are saved atomically with their `EvidenceRecord` and `'profile'` `AuditRecord`. Historical reports for the same version are preserved under unique report IDs.
   - Cancelled or failed profiling runs update only `jobs` (`status: 'cancelled' | 'failed'`) and never write to `profiles` or `evidence`.
   - `deleteDatasetWithGc` removes associated `profiles` and `evidence` rows when a dataset is deleted, preserving M1 shared-`Source` reference counting.
3. **UI (`src/features/quality/` & Dataset Detail `Quality` tab):**
   - Lives inside the Dataset Detail **Quality** tab (`/library/$datasetId?tab=quality`).
   - Uses lightweight SVG/CSS visualizations (`CompletenessBar`, `MiniHistogramSvg` with "View as table" toggle, `TopValuesBars`); ECharts stays deferred to M4.
   - Displays factual counts and percentages only (no arbitrary overall quality score).
   - Cleaning Studio (`/cleaning`) remains honestly unavailable until M3.

## 2. Metric Definitions and Method Alignment

All numeric and aggregate calculations are aligned against the dev-only Python reference oracle ([`tests/oracle/generate.py`](../tests/oracle/generate.py), expected outputs committed in [`tests/oracle/expected/m2_profiles.json`](../tests/oracle/expected/m2_profiles.json)):

| Category | Metrics | Method & JS Boundary Rule |
|---|---|---|
| Dataset-level | `totalRows`, `totalColumns`, `totalCells`, `totalNullCells`, `completenessPct`, `emptyRowCount`, `allNullColumns`, `exactDuplicateRowCount`, `exactDuplicateGroupCount`, `exactDuplicateInvolvedRows`, `asOfDate`, `createdAt` | Exact over full dataset; provenance columns (`_dm_row_id`, `_dm_src_ref`) excluded from user-column completeness, empty-row, and duplicate scopes. |
| Completeness | `nonNullCount`, `nullCount`, `nullPct`, `emptyStringCount`, `whitespaceOnlyCount` | Exact over 100% of rows. `emptyStringCount` and `whitespaceOnlyCount` are `null` (unavailable) for non-text columns. |
| Uniqueness | `distinctCount`, `uniquenessPct`, `distinctIsApproximate`, `distinctMethod` | Exact `COUNT(DISTINCT col)` for exact scans; `APPROX_COUNT_DISTINCT(col)` (DuckDB HyperLogLog, ~2% typical error) in Large-tier sampled mode, explicitly labelled approximate. |
| Numeric (`integer`, `decimal`) | `min`, `max`, `mean`, `stdDev`, `p05`, `p25`, `median`, `p75`, `p95`, `iqr`, `mad`, `histogram`, `outlierSummary` | `min`/`max` formatted as VARCHAR in SQL (`castBigIntToDouble: false`, `castDecimalToDouble: false`); `stdDev` is sample standard deviation (`STDDEV_SAMP`, `ddof = 1`, `null` when `n < 2`); quantiles use linear interpolation (`QUANTILE_CONT`, matching `numpy.quantile(..., method='linear')`); `mad = median(|x - median|)`; histograms use equal-width bins bounded to 6..16 bins via Freedman-Diaconis / Sturges. `numeric` is `null` for non-numeric columns. |
| Text (`text`) | `minLength`, `maxLength`, `avgLength`, `leadingTrailingWhitespaceCount`, `topValues` | Unicode character length (`length()`); `col != trim(col)` for whitespace; top 10 values ordered by count descending then value ascending, with remaining rows grouped as `otherCount`. `text` is `null` for non-text columns. |
| Temporal (`date`, `datetime`) | `minDate`, `maxDate`, `spanDays`, `futureDateCount`, `implausiblePastDateCount` | Formatted in SQL via `strftime` (no microsecond truncation through Arrow JS). Future dates evaluated strictly `> asOfDate`; implausible past dates strictly `< 1900-01-01`. `temporal` is `null` for non-temporal columns. |
| Type & validity | `castFailureCount`, `identifierHint` | `castFailureCount` sourced directly from M1 `VersionRecord.castFailuresByColumn` and failure sidecar examples. |

## 3. Quality Issue Detectors and Limitations

Every finding carries severity (`high | medium | low | info`), classification (`quality_issue | anomaly_indicator | advisory_hint`), affected row & column counts, percentages, detection method, exact/approximate status, sample size, limitations caveat, and traceable examples (`_dm_row_id`, `_dm_src_ref`).

| # | Detector Kind | Classification | Rule Summary | Known Limitation / Caveat |
|---|---|---|---|---|
| 1 | `missing_values` | Quality issue | `nullCount > 0` on non-empty column (`medium` when >= 20%, else `low`) | Cannot distinguish intentionally optional fields from collection errors. |
| 2 | `empty_rows` / `all_null_column` | Quality issue | All user columns `NULL` in a row / all values `NULL` in a column | Blank spreadsheet separator rows or optional notes columns trigger this check. |
| 3 | `constant_column` | Advisory hint | `nonNullCount >= 2` and `distinctCount === 1` | Filtered exports (e.g., single-region slice) naturally contain constant columns. |
| 4 | `exact_duplicate_rows` | Quality issue | Two-phase hash prefilter (`GROUP BY hash(...) HAVING count > 1`) followed by exact full-column equality `GROUP BY` across all user columns (ignoring `_dm_row_id` and `_dm_src_ref`) | Hash collisions never cause false positives; legitimate repeated anonymous line items can still match. |
| 5 | `identifier_duplicates` | Quality issue | Non-null duplicate values inside single columns marked `role = 'identifier'` or flagged `likely_identifier` | Foreign keys (e.g., `customer_id` in orders) or multi-line order IDs repeat legitimately. |
| 6 | `user_key_duplicates` | Quality issue | Collision-safe uniqueness check on explicit user-selected single or composite column combinations | Composite keys are only checked when selected by the user; never auto-guessed. |
| 7 | `leading_trailing_whitespace` | Quality issue | Text rows where `col != trim(col)` | Original text is intentionally preserved during import; trimming belongs to M3. |
| 8 | `category_variants` | Quality issue | Low/medium-cardinality (`<= 250` distinct) non-identifier text columns where `lower(trim(col))` groups `>= 2` raw spellings | Case-sensitive codes may intentionally differ in case. |
| 9 | `fuzzy_category_suggestion` | Advisory hint | DuckDB built-in `jaro_winkler_similarity >= 0.88` (with edit distance `<= 2`) or `damerau_levenshtein = 1` on distinct non-code labels (`<= 100` distinct) | Suggestion only; requires human review and must never be auto-merged. |
| 10 | `type_mismatch_or_invalid_number` | Quality issue | M1 sidecar cast failures on non-temporal columns, or text columns where `>= 55%` of values look numeric alongside non-numeric tokens | Columns mixing numeric codes with status strings (`TBD`, `HOLD`) trigger this check. |
| 11 | `mixed_or_invalid_dates` | Quality issue | M1 sidecar cast failures on date/datetime columns, or text columns with `>= 2` date pattern families, calendar-invalid dates (e.g. `2025-02-30`), or `>= 40%` date-shaped strings mixed with non-date text | Free-text schedule columns can legitimately mix dates with notes. |
| 12 | `implausible_or_future_dates` | Anomaly indicator | Parsed date/datetime values `> asOfDate` or `< 1900-01-01` | Contract expirations or schedules legitimately have future dates; archives may predate 1900. |
| 13 | `numeric_outliers` | Anomaly indicator | Non-identifier numeric columns: Tukey `1.5x IQR` (`IQR > 0`) and robust MAD z-score `|0.6745 * (x - median) / MAD| > 3.5` (`MAD > 0`) | Never classified as errors; skewed business distributions naturally contain extreme valid values. |
| 14 | `likely_identifier` | Advisory hint | Non-identifier columns (`n >= 10`) with high uniqueness (`>= 95%` text, `>= 98%` integer) plus structured token pattern, uniform compact length, or identifier-like header name | High-cardinality codes or short free-text can resemble identifiers. |

## 4. Sampling and Large-Dataset Strategy

Existing M1 hard limits (`src/engine/limits.ts`) are unchanged (CSV up to 5M rows / 400 MB / 60M cells; Excel up to 8M cells / 100 MB).

- **Comfortable tier (`<= 1,000,000` rows in `auto` mode):** Full exact scans for all base stats, distinct counts, quantiles, histograms, outliers, text checks, and collision-safe exact duplicates.
- **Large tier (`> 1,000,000` rows in `auto` mode):**
  - Linear base statistics (`totalRows`, `nullCount`, `emptyStringCount`, `min`, `max`, `mean`, `stdDev`, temporal bounds, cast failures) remain **exact across 100% of rows**.
  - Distinct counts use DuckDB `APPROX_COUNT_DISTINCT` (HyperLogLog) and carry `distinctIsApproximate: true` + UI badges.
  - Expensive distribution, quantile, histogram, outlier, whitespace, and text pattern checks run over a **deterministic stride sample** targeting `~100,000` rows using `((_dm_row_id - 1) % stride) = 0` where `stride = max(2, floor(datasetRows / 100_000))`. Because `_dm_row_id` is 1-based and contiguous, repeated runs sample the exact same rows without cross-engine RNG drift.
  - Wide tables are batched at `<= 25` columns per SQL statement.
  - Users can manually trigger **"Run exact full scan"** with staged progress and working **Cancel** support.
  - Exact duplicate checks use the two-phase hash prefilter + exact equality verification and wrap execution in a WebAssembly memory guard (`exactDuplicateStatus: 'skipped_memory_guard'` if memory is exhausted, rather than crashing the tab).

## 5. Benchmarks and Verification

Measured via `npm run bench:m2` ([`scripts/bench/m2-bench.ts`](../scripts/bench/m2-bench.ts)) in headless Edge against the production `dist/` build served with enforced `public/_headers` (`scripts/serve-dist.ts --report-csp`; raw file: `tests/bench/results/2026-12-29-m2.json`):

| Benchmark Fixture | Size | Profiling Mode | Import Time | Profile Wall Time | Main JS Heap | Exact Duplicates Status | CSP Violations |
|---|---|---|---|---|---|---|---|
| `csv_100k_x_20` (100k × 20) | 13.85 MB | Exact full scan (100,000 rows) | 13,462 ms | **10,244 ms** | 15.8 MiB | `exact` (0 extra) | 0 |
| `csv_text_heavy_1m` (1M × 4, ~125-char text) | 145.58 MB | Exact full scan (1,000,000 rows) | 17,129 ms | **35,108 ms** | 11.2 MiB | `exact` (0 extra) | 0 |
| `csv_retail_5m_x_12` (5M × 12, 60M cells) | 397.35 MB | Auto sampled (exact linear + 100k stride every 50th row + HLL distinct) | 151,402 ms | **56,540 ms** | 11.7 MiB | `exact` (0 extra) | 0 |

See [FEASIBILITY.md](FEASIBILITY.md) §11 and [DECISIONS.md](DECISIONS.md) §7 for full test, browser-integration, and Cloudflare Pages preview verification records (`https://25ded9ad.datamind-analytics.pages.dev`, branch preview `https://feat-m2-data-quality.datamind-analytics.pages.dev`).
