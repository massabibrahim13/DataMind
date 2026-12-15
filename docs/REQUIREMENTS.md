# DataMind — Requirements

| | |
|---|---|
| Status | v0.3: approved with M0-review corrections (browser-only architecture) |
| Date | 2026-12-15 |
| Priority key | **M** = must have for v0.1 · **S** = should have (v0.1 if time allows, else v0.2) · **L** = later milestone |

Requirement IDs are stable. Tests and pull requests reference them, for example
`FR-ING-004`. A requirement is done only when its acceptance criteria are covered by automated
tests (see [TESTING_STRATEGY](TESTING_STRATEGY.md)).

---

## 1. Functional requirements

### 1.1 Ingestion (FR-ING)

| ID | Pri | Requirement | Acceptance criteria |
|---|---|---|---|
| FR-ING-001 | M | Accept delimited text (CSV, TSV, TXT), XLSX, XLSM and XLS. XLSB and ODS: S. | Each format in the fixture catalog imports, or fails with a specific, actionable error |
| FR-ING-002 | M | Identify the format from magic bytes, not the file extension | A renamed file (`.xlsx` that is really CSV) is detected and the user is warned |
| FR-ING-003 | M | Detect the text encoding from the BOM, strict UTF-8 validation and ranked candidates (windows-1252, ISO-8859-x, UTF-16). The user can override it. | UTF-8, UTF-8-BOM, UTF-16LE and windows-1252 fixtures decode correctly. Mojibake is visible in the preview when the user chooses the wrong encoding. |
| FR-ING-004 | M | Detect the delimiter, quote and escape characters, the header row(s) and leading junk rows, each with a confidence level. Low confidence requires an explicit user choice. | Fixtures with `,` `;` `\t` `|` delimiters, title rows above the header, and no header at all |
| FR-ING-005 | M | Excel: list sheets with their dimensions, detect table regions and header rows, combine multi-row headers, handle merged cells, use cached formula values, and flag hidden rows and columns | Each irregular-workbook fixture produces the documented ImportSpec |
| FR-ING-006 | M | XLSM files are read for cell values only. VBA is never extracted or executed. | The macro fixture imports values. The detection report shows "macros present, not executed". |
| FR-ING-007 | M | Normalize column names (trim, collapse whitespace, de-duplicate) while preserving the original header text | `Sales`, ` Sales ` → `Sales`, `Sales_2`, and the originals are stored |
| FR-ING-008 | M | Infer types: boolean, integer, decimal, date, datetime, text. Numbers use locale-aware decimal and thousands separators and handle `%` and currency symbols. | Type inference matches the expected output for each typing fixture |
| FR-ING-009 | M | Flag ambiguity instead of guessing: day/month order, `1,234` vs `1.234`, two-digit years, mixed formats | The ambiguity fixtures produce a blocking "needs decision" item in the preview |
| FR-ING-010 | M | Infer semantic roles: identifier, additive measure, non-additive measure (rate, price, %), dimension, date/time, geography, boolean, free text. Each role gets a default aggregation, unit and format. The user can override them. | IDs are never summed. Percentages default to average, or a weighted average when a weight column is declared. |
| FR-ING-011 | M | The import preview shows interpreted rows, a toggle to the raw values, per-column type and issues, row and column counts, and warnings | The UI test drives a full preview → correct → import flow |
| FR-ING-012 | M | The ImportSpec is declarative, saved, versioned and re-runnable | Re-running a stored ImportSpec on the original file gives the same row checksum (`dm-rowsha256-v1`, DATA_INTEGRITY §5.1) |
| FR-ING-013 | M | Store the original file bytes unchanged, with their SHA-256 | Re-reading the stored original matches the hash taken at upload |
| FR-ING-014 | M | Each sheet or table becomes its own dataset | A 3-sheet workbook gives 3 datasets |
| FR-ING-015 | S | Suggest relationships between datasets (candidate keys, value overlap). Never join automatically. | Suggestions show overlap statistics. Nothing is joined until the user confirms. |
| FR-ING-016 | M | Give actionable errors for: password-protected, corrupt or truncated, empty, oversized, unsupported or ambiguous files | Each corrupt fixture produces its documented error code and message |
| FR-ING-017 | M | Enforce the single set of limits in ARCHITECTURE §9.2: file size, rows, cells, ZIP uncompressed size and compression ratio, and parse timeout. One `limits.ts` module is the source for the engine, the UI and the docs. | Zip-bomb and oversize fixtures are rejected before a full parse. A file just inside each Large-tier bound imports with the "large file" warning. |
| FR-ING-018 | M | Never drop malformed rows silently. Ragged or unparseable lines are captured, counted and inspectable. | The ragged-CSV fixture reports the exact rejected line numbers |

### 1.2 Data quality (FR-DQ)

| ID | Pri | Requirement | Acceptance criteria |
|---|---|---|---|
| FR-DQ-001 | M | Profile each column: type, null count and %, distinct count, top values, min/max/mean/quantiles, text lengths, parse failures | Profiles match oracle values on the fixtures |
| FR-DQ-002 | M | Detect these issues: missing values, exact duplicate rows, key duplicates, case and whitespace category variants, leading/trailing whitespace, type mismatches, invalid numbers, mixed date formats, implausible or future dates, outliers (IQR and MAD), constant columns, empty rows and columns, likely-identifier columns | Each issue type has a fixture that triggers it, and a clean fixture triggers none |
| FR-DQ-003 | M | Each issue has a severity, affected row and column counts, examples with row references, and an explanation | The UI test confirms an example row can be opened in the Explorer |
| FR-DQ-004 | M | The data quality report can be viewed and exported (HTML, Markdown) | Export snapshot test |
| FR-DQ-005 | M | The profile and issues are recomputed for each dataset version, and the report states which version it describes | The report header shows the version and checksum |
| FR-DQ-006 | S | Suggest near-duplicate categories using a fuzzy distance (suggestion only). It uses DuckDB's built-in `jaro_winkler_similarity` and `damerau_levenshtein`, so there is no new dependency. | Suggestions require approval for each mapping |

### 1.3 Cleaning Studio (FR-CLN)

| ID | Pri | Requirement | Acceptance criteria |
|---|---|---|---|
| FR-CLN-001 | M | For each proposal: explain the problem, explain the correction, preview the result, show affected rows and columns, and show before/after statistics | Each step type has a preview test |
| FR-CLN-002 | M | Typed step catalog (see DATA_INTEGRITY §6) compiled to SQL. No free-form code. | Every step has a Zod schema and a SQL compile test |
| FR-CLN-003 | M | Risk-classed approval policy. Consequential steps need explicit confirmation that shows the impact. | E2E: removing duplicates requires a confirm dialog that shows the row delta |
| FR-CLN-004 | M | Each applied step creates an immutable dataset version | Previous versions stay queryable and unchanged (checksum test) |
| FR-CLN-005 | M | Undo and redo. Editing or removing a mid-recipe step rebuilds from the base. | Property test: apply → undo gives the same checksum |
| FR-CLN-006 | M | An audit log records who (local user), what, when, parameters, impact, and the version ids | Every step leaves an audit entry, checked in tests |
| FR-CLN-007 | M | Never delete rows, impute values, or turn non-null values into null without approval. Parse failures are recorded together with the original values. | Cast-failure fixture: failures are listed with their original text |
| FR-CLN-008 | M | Export the cleaned data as CSV, XLSX or Parquet. Text cells that start with `= + - @ \t \r` are escaped in CSV and XLSX. | Formula-injection fixture exports safely |
| FR-CLN-009 | L | Replay a recipe on a replacement source, with a review of steps that no longer apply | See FR-VER |

### 1.4 Analytics engine (FR-AN)

| ID | Pri | Requirement | Acceptance criteria |
|---|---|---|---|
| FR-AN-001 | M | Descriptive statistics (count, nulls, sum, mean, median, std, quantiles, min, max) | Matches the oracle within the documented tolerance |
| FR-AN-002 | M | Distributions: histogram with stated binning, skewness, kurtosis | Matches the oracle |
| FR-AN-003 | M | Grouped aggregations with typed QuerySpecs (measure, aggregation, group-by, filters, sort, limit) | SQL compile tests and result tests |
| FR-AN-004 | M | Correlations (Pearson, Spearman) with n, p-value and a multiple-comparison note. Only pairs above the minimum n are reported. | Matches the scipy oracle |
| FR-AN-005 | M | Time series: aggregation at day, week, month, quarter or year grain; gap detection; partial-period flags | A partial last month is flagged, never silently compared |
| FR-AN-006 | M | Trend detection: Mann–Kendall test with a Theil–Sen slope | Matches the oracle |
| FR-AN-007 | M | Period comparison and contribution ("what changed and where") analysis | Contributions sum exactly to the total change |
| FR-AN-008 | M | Outlier detection (IQR, robust z-score via MAD) that flags but never removes | Matches the oracle |
| FR-AN-009 | L | Time-series anomaly detection (seasonal decomposition residuals) | Oracle and synthetic injected anomalies |
| FR-AN-010 | L | Segmentation and clustering (k-means on standardized features, silhouette score) | Matches sklearn within tolerance on fixed seeds |
| FR-AN-011 | L | Regression (OLS with coefficients, SE, CI, p, R², diagnostics) and classification (logistic regression, decision tree) with holdout metrics | Matches the statsmodels/sklearn oracles |
| FR-AN-012 | L | Forecasting (ETS-family, seasonal naive baseline) with prediction intervals and a backtest error | Matches the oracle, and the baseline comparison is shown |
| FR-AN-013 | L | What-if scenarios with explicit, editable assumptions | Assumptions are recorded in the evidence |
| FR-AN-014 | M | Suitability gating: every analysis declares its preconditions and refuses unsuitable data with reasons | Forecasting refuses fewer than 2 seasonal cycles; correlation refuses n below the minimum |
| FR-AN-015 | M | Every result produces an EvidenceRecord (see DATA_INTEGRITY §9) | Schema validation test on every tool output |

### 1.5 Data Explorer (FR-EXP)

| ID | Pri | Requirement |
|---|---|---|
| FR-EXP-001 | M | Virtualized table with paging in the worker, sorting, column filters, and column profile headers |
| FR-EXP-002 | M | Filter builder (typed predicates), group-by and pivot, with aggregation picker constrained by semantic role |
| FR-EXP-003 | M | Chart builder over the same QuerySpec. Each chart can show its underlying data table and its evidence. |
| FR-EXP-004 | M | Save an exploration as an Analysis (spec plus evidence), and reopen it against the same or a newer version |
| FR-EXP-005 | L | Read-only SQL console (see ARCHITECTURE §10.3 for guards) |

### 1.6 Dashboards (FR-DB)

| ID | Pri | Requirement |
|---|---|---|
| FR-DB-001 | M | Generate a starter dashboard automatically from semantic roles (KPIs for additive measures, trend for date × measure, breakdowns for low-cardinality dimensions). Each visual states why it was chosen. |
| FR-DB-002 | M | KPI cards with value, comparison period, delta and sample size |
| FR-DB-003 | M | Charts: line, area, bar (grouped and stacked), scatter, histogram, table, heatmap. Donut only for ≤ 6 parts of a whole. |
| FR-DB-004 | M | Dashboard-level filters and a date-range selector |
| FR-DB-005 | M | Edit mode (add, remove, resize, rearrange visuals) and view mode. Save and reopen. |
| FR-DB-006 | M | Export each visual as PNG and its data as CSV. The dashboard prints to PDF through the browser's print dialog with a print stylesheet (DataMind does not generate PDF files itself). |
| FR-DB-007 | L | Cross-filtering (clicking a mark filters the other visuals). Scheduled for M10, after v0.1. |
| FR-DB-008 | M | Responsive layout: 12-column grid, stacked on narrow viewports |
| FR-DB-009 | M | Each visual has a title, axis labels with units, number formatting by semantic role, and a stated purpose |

### 1.7 AI Advisor (FR-AI)

| ID | Pri | Requirement |
|---|---|---|
| FR-AI-001 | M | Answer natural-language questions about the selected dataset version only |
| FR-AI-002 | M | Controller pipeline: interpret → plan → validate → execute tools → check → narrate → verify (AGENT_DESIGN §4) |
| FR-AI-003 | M | Only registered, typed, read-only tools can run. No code execution of any kind from model output. |
| FR-AI-004 | M | Answers use a claim taxonomy (observation, association, hypothesis, forecast, assumption, recommendation), each claim linked to evidence |
| FR-AI-005 | M | Every number in an answer is verified against the cited evidence. Unmatched numbers are flagged. |
| FR-AI-006 | M | Questions the data cannot answer are explicitly declined, with the reason and what data would be needed |
| FR-AI-007 | M | No causal claims from observational data. Causal wording is downgraded to a hypothesis. |
| FR-AI-008 | M | A visible run trace shows the steps, tools, arguments, durations and evidence |
| FR-AI-009 | M | Conversation history is saved per project and dataset |
| FR-AI-010 | M | The AI runtime is optional (see NFR-AI-001). Without a model, three things replace free-text questions and model narration: Guided Ask (the structured question builder, which runs the same playbooks and tools), deterministic Auto-Insights, and the deterministic narrator. |
| FR-AI-011 | M | Model management: capability check, tier recommendation, explicit download consent with size, progress, cancel, and cache deletion |
| FR-AI-012 | S | Suggested follow-up analyses that run real tools |
| FR-AI-013 | L | AI-drafted dashboards (draft only, saved after user confirmation) |
| FR-AI-014 | L | Optional Ollama runtime via a local OpenAI-compatible endpoint |

### 1.8 Reports (FR-RPT)

| ID | Pri | Requirement |
|---|---|---|
| FR-RPT-001 | M | Data quality report per dataset version |
| FR-RPT-002 | M | Analysis report assembled from pinned findings and analyses, with an evidence appendix |
| FR-RPT-003 | M | Export to HTML and Markdown. PDF through the browser's print dialog with a print stylesheet. |

### 1.9 Workspace, storage and versions (FR-WS, FR-VER)

| ID | Pri | Requirement |
|---|---|---|
| FR-WS-001 | M | Projects contain sources, datasets, analyses, dashboards, conversations and reports |
| FR-WS-002 | M | A persistent storage indicator shows: stored in this browser, the persistence state, and usage. Usage comes from the app's own per-project accounting, with `estimate().usage` as a cross-check. It never shows `estimate().quota` as real capacity: Chromium reports a static `usage + 10 GiB` (measured in M0). |
| FR-WS-003 | M | Request persistent storage (`navigator.storage.persist()`), with an explanation |
| FR-WS-004 | M | Export the workspace or a single project to one `.datamind` file. Import with validation. |
| FR-WS-005 | M | Delete a project and all its stored bytes. Clear all data. |
| FR-WS-006 | M | Single-writer safety across tabs. A second tab shows a notice and does not corrupt data. |
| FR-WS-007 | M | Interrupted operations (tab closed mid-import) are detected on the next load and cleaned up safely |
| FR-VER-001 | L | Replace a dataset's source with a newer file. Re-apply the ImportSpec with column matching. Replay the recipe with review. |
| FR-VER-002 | L | Compare versions: schema diff (added, removed, renamed, retyped columns), row counts, key metric deltas, distribution shifts |

### 1.10 Settings (FR-SET)

| ID | Pri | Requirement |
|---|---|---|
| FR-SET-001 | M | AI Runtime: WebGPU status, adapter info, model tier, download and delete, runtime selection (WebLLM / none; Ollama later) |
| FR-SET-002 | M | Storage: usage, persistence, export and import, clear |
| FR-SET-003 | M | Display: number and date formatting locale, theme (light, dark, system) |
| FR-SET-004 | M | About and privacy: every external host the app contacts and why, version information, licenses |

---

## 2. Non-functional requirements

### 2.1 Privacy (NFR-PRIV)

| ID | Requirement |
|---|---|
| NFR-PRIV-001 | The app never transmits dataset bytes, cell values, column names or derived results off the device. The one exception is the optional, user-configured loopback Ollama runtime (M11), which receives schema metadata and tool-result digests only. Product copy states this as "processed on this device, not uploaded". It never says data "cannot" leave the device (ARCHITECTURE §10.1 lists what CSP does not cover). |
| NFR-PRIV-002 | The CSP `connect-src` allowlist is exactly the list in ARCHITECTURE §10.1:<br>• same origin<br>• the versioned DuckDB path on jsDelivr<br>• `huggingface.co/mlc-ai/` and Hugging Face's CDN `*.hf.co` (the one documented wildcard)<br>• the WebLLM model-library path until it is self-hosted (M7)<br>Loopback Ollama is added only in M11. There is no `blob:` and no other wildcard.<br>Verified by an E2E network-capture test with two checks: every request goes to a listed host, and no request URL or body contains the canary strings planted in the test fixture. |
| NFR-PRIV-003 | No analytics, telemetry, tracking pixels, third-party fonts or cookies |
| NFR-PRIV-004 | Model downloads happen only after explicit consent. The UI states that the weight host sees the user's IP and user-agent, not their data. |

### 2.2 Security (NFR-SEC)

| ID | Requirement |
|---|---|
| NFR-SEC-001 | Strict CSP: `frame-ancestors 'none'`, `object-src 'none'`, `worker-src 'self'`, and no `'unsafe-eval'` (only `'wasm-unsafe-eval'`). M0 measured that DuckDB-WASM and WebLLM need nothing more. Adding `'unsafe-eval'` or `blob:` requires a measured necessity and a DECISIONS entry. |
| NFR-SEC-002 | All file content, header text, sheet names and cell values are untrusted. They are rendered as text only and never interpreted as HTML, Markdown links, images or instructions. |
| NFR-SEC-003 | LLM output is parsed only as schema-validated JSON. Rendered text is escaped, and external links and images are never rendered from model output. |
| NFR-SEC-004 | Resource limits on parsing (size, cells, time) and queries (timeout, row limits). Heavy work runs in workers and can be cancelled. |
| NFR-SEC-005 | Supply chain: lockfile and exact pins for the engine, model and parser packages. The engine wasm loaded from the CDN is checked by SRI in the service worker. Self-hosted binaries (the DuckDB parquet extension, and the WebLLM model libraries from M7) are hash-checked at build time. Dependency audit in CI. |
| NFR-SEC-006 | Imported workspace files are validated against a schema. Nothing in them is executed. |
| NFR-SEC-007 | CSV and XLSX exports neutralize formula injection |

### 2.3 Performance (NFR-PERF)

Targets for a mid-range 2022+ laptop (Chrome, 16 GB RAM). M0 and M1 benchmarks validate them,
and DECISIONS records the measured values.

| ID | Target |
|---|---|
| NFR-PERF-001 | App shell interactive < 2.5 s on broadband (first visit, excluding the engine binary). Repeat visits < 1 s from cache. |
| NFR-PERF-002 | Initial app JS ≤ 350 KB gzip. ECharts, SheetJS, WebLLM and ML libraries are lazy-loaded by route or feature. |
| NFR-PERF-003 | Import 100k rows × 20 columns CSV: < 5 s to preview, < 15 s to dataset v1 |
| NFR-PERF-004 | Grouped aggregation on 1M rows: p50 < 1 s |
| NFR-PERF-005 | UI input response < 100 ms. Operations over 300 ms show progress. Operations over 2 s can be cancelled. |
| NFR-PERF-006 | Advisor: the first progress event appears < 500 ms after submit. Total answer time is reported, and the budget depends on the model tier (AGENT_DESIGN §3). |
| NFR-PERF-007 | Engine load: the 5.2 MB (brotli) DuckDB engine download shows progress on first visit. Warm loads come from the service-worker cache. M0 measured a cold load of 7–45 s on the development connection (network-bound) and a warm load of 1.2 s. |

### 2.4 Compatibility (NFR-COMP)

| ID | Requirement |
|---|---|
| NFR-COMP-001 | Core (non-AI) support by browser:<br>• **Supported and tested in CI:** current and previous major versions of Chrome and Edge (primary) and Firefox on desktop.<br>• **Safari: best-effort.** Automated runs use Playwright WebKit, which approximates Safari but is not Safari. No macOS device is available, so real-Safari issues are fixed when reported, and the docs say "best-effort". |
| NFR-COMP-002 | AI: browsers with WebGPU (Chrome/Edge 113+ on Windows/macOS/ChromeOS; Firefox 141+ on Windows, 145+ on Apple Silicon macOS; Safari 26+). Linux support varies and is detected at runtime. |
| NFR-COMP-003 | Feature detection at runtime, not user-agent sniffing. Clear messaging when a feature is unavailable. |

### 2.5 Accessibility (NFR-A11Y)

| ID | Requirement |
|---|---|
| NFR-A11Y-001 | WCAG 2.2 AA: contrast, focus visibility, full keyboard navigation, reduced-motion support |
| NFR-A11Y-002 | Every chart has an accessible name, a text summary, and a "view as table" alternative. Color is never the only means of conveying information. |
| NFR-A11Y-003 | axe-core checks in E2E tests on every primary screen, with zero serious or critical violations |

### 2.6 Reliability and integrity (NFR-REL)

| ID | Requirement |
|---|---|
| NFR-REL-001 | Metadata writes are transactional (IndexedDB). Data files are written to temporary paths and committed by a metadata update. Orphan cleanup runs only in `tmp/`. |
| NFR-REL-002 | Quota-exceeded and eviction are handled with clear messaging and no partial versions |
| NFR-REL-003 | Each version can be recomputed and verified with its full-row SHA-256 checksum (DATA_INTEGRITY §5.1); the source file keeps its own byte-level SHA-256 |
| NFR-REL-004 | The app recovers from worker crashes (engine restart) without corrupting data |

### 2.7 Maintainability (NFR-MNT)

| ID | Requirement |
|---|---|
| NFR-MNT-001 | TypeScript strict mode. `src/engine` and `src/agent` have no React or DOM imports and are testable in Node. |
| NFR-MNT-002 | Every typed spec (ImportSpec, Step, QuerySpec, ToolCall, EvidenceRecord, DashboardSpec, workspace manifest) has a version field and a migration path |
| NFR-MNT-003 | Docs and DECISIONS are updated in the same PR as architecture-affecting changes |

### 2.8 AI is optional (NFR-AI)

| ID | Requirement | Acceptance criteria |
|---|---|---|
| NFR-AI-001 | AI inference is optional. Every M-priority feature except free-text interpretation and model narration is fully functional without WebGPU, without a downloaded model, and after the user declines the download. This covers import, quality, cleaning, Explorer, dashboards, reports, workspace export and import, Guided Ask, Auto-Insights and the deterministic narrator. | The complete v0.1 E2E suite passes in a browser where WebGPU is unavailable. The network capture shows zero requests to model hosts. The AI-on suites are separate and add to it. |
| NFR-AI-002 | No deterministic feature may depend on, wait for, or import the LLM worker or the WebLLM bundle | A bundle check confirms the main chunk does not contain WebLLM. The import graph keeps `src/agent/providers/webllm` reachable only from the LLM worker. |
| NFR-AI-003 | The app never implies the AI is required, or that answers are better with it, for the deterministic parts. Model limitations are stated in the UI (tier, measured speed, "small local model: may misread questions"). | Copy review checklist in the M7 exit criteria |

### 2.9 Cost (NFR-COST)

| ID | Requirement |
|---|---|
| NFR-COST-001 | $0 recurring cost: Cloudflare Pages Free, GitHub Free, public CDN and model hosts. No mandatory paid service. |
| NFR-COST-002 | Any proposal that adds a cost, even an optional one such as a custom domain, needs explicit approval |
