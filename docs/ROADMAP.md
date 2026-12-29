# DataMind — Roadmap

| | |
|---|---|
| Status | v0.3: approved with M0-review corrections |
| Date | 2026-12-15 |
| Current milestone | **M0 is done** (2026-12-16). Part A (feasibility spikes): results in [FEASIBILITY.md](FEASIBILITY.md). Part B (foundations): every exit criterion verified on production (see Progress below). Next is the design review of the shell (UI_UX_SPEC §11), then M1 after its plan is approved. |

## 1. Process for every milestone

1. Read CLAUDE.md, this roadmap, and the docs for the milestone's area. Inspect the existing code.
2. Write a short implementation plan in the PR or issue, with scope, files and risks.
3. Implement only the milestone scope. No unrelated refactors.
4. Write and run tests at the levels in [TESTING_STRATEGY](TESTING_STRATEGY.md). Fix failures.
5. Verify in a real browser against the production build (`npm run serve:dist`, which applies
   the production headers), then on the Pages preview deployment.
6. Run the design review in [UI_UX_SPEC](UI_UX_SPEC.md) §11 on every new or changed screen, and
   fix what it finds. The design, UX and writing standards (UI_UX_SPEC §1, §10) apply to every
   milestone from M1 to M7.
7. Update the docs: requirements status, DECISIONS (with any measured numbers), this roadmap.
8. Report what was done, what was verified and how, the design review result, what remains, and
   any newly discovered risks.

A milestone is **not done** until its exit criteria are verified by automated tests and a manual
check on the deployed preview. "Done" never means "looks right in the UI". No fake buttons: a
control appears only when its feature works.

## 2. Milestones

### M0 — Feasibility and foundations *(go/no-go gate)*

#### Part A — Feasibility spikes: **done (2026-12-15)**

The spikes ran on the development laptop (§13 of ARCHITECTURE) with a throwaway harness in
`spikes/m0-feasibility/`: Vite multi-page, a Playwright runner, a local server with an enforced
CSP, and a memory sampler.

- Raw results: `spikes/m0-feasibility/results/*.json`
- Write-up: [FEASIBILITY.md](FEASIBILITY.md)

| Spike | Result | Go/no-go |
|---|---|---|
| S1 DuckDB-WASM: loading under CSP, Parquet in OPFS, `store_rejects`, Arrow types, 1M/5M benchmarks, checksum | All work. Two findings changed the design: **parquet is an extension** that must be self-hosted, and the **service worker + SRI** loading path is needed for the strict CSP. | **Go.** SW + SRI engine loading and a self-hosted parquet extension. |
| S2a WebGPU | Real Intel gen-9 adapter with `shader-f16`, in Edge and Chrome, headed and headless | **Go** (q4f16 builds) |
| S2b WebLLM: model load, speed, constrained JSON, CSP hosts, accuracy, stability | Loads and runs under the final CSP (`*.hf.co` needed). Constrained JSON works once grammar schemas drop length/count keywords (43–93 s compile → about 1 s) and the think prefix is stripped. On the UHD 620: 40–60 s per Interpret call, 0.8B accuracy far below the gate, and **6 GPU driver resets in 6 runs**. 1.7B/2B accuracy unmeasured. | **Go** for loading and constrained JSON. **No-go** for interactive free-text Ask on this device. Guided Ask is the default and AI is opt-in (ADR-018, accepted 2026-12-15). |
| S3 SheetJS: 50k/300k/600k-row XLSX, merges, hidden rows and columns, formats, 1904 dates, formulas without cached values | Works up to 7.2M cells (42.8 s, 1.28 GB) | **Go**, with the XLSX limits in ARCHITECTURE §9.2 |
| S4 Storage: `persist()`, `estimate()`, OPFS throughput, `move()`, Web Locks, restart survival | Works in Edge and Chrome. `persist()` is denied on a fresh profile. `estimate()` quota is static. | **Go**, with honest persistence messaging and workspace export prompts |
| CSP | `'unsafe-eval'` is not needed. `worker-src 'self'` without `blob:`. `connect-src` with no `blob:` and exact sources plus one documented wildcard (`*.hf.co`). | **Go.** Final policy is in ARCHITECTURE §10.1. |

Not covered by the spikes, so carried as open items:

- Firefox and Safari storage and WebGPU behaviour (tested from M1 in CI with Playwright Firefox
  and WebKit)
- an 8 GB-RAM device
- a text-heavy (wide-string) fixture (M1)
- running on the real `pages.dev` origin (Part B)
- WebLLM accuracy for Qwen3-1.7B, Qwen3.5-2B and the 4B models, and AI speed on any GPU other
  than the UHD 620 (GPU resets stopped the runs; M6, ideally on a second device)
- whether a reboot clears the GPU resets on the development laptop (DECISIONS U17)

#### Part B — Foundations (scope for implementation)

1. **Repository.** `git init`, an audit of every file for secrets, personal data, datasets and
   model files, then the public GitHub repo [`massabibrahim13/DataMind`](https://github.com/massabibrahim13/DataMind)
   (created by the user on 2026-12-15; the user approved pushing).
   - The first commit goes on `main`, because a new repository needs a default branch. It holds
     the docs, `.gitignore`, a README, and the spike harness with its result JSON.
   - All later work goes on feature branches merged through pull requests, which also gives each
     PR a Pages preview deployment.
   - Commits use the GitHub no-reply address, so no personal email is published.
   - Not committed: fixtures, profiles, `dist`, the vendored extension, raw spike logs.
2. **Scaffold.**
   - Vite 8, React 19, Tailwind 4, shadcn/ui (theme tokens from UI_UX_SPEC), TanStack Router,
     Biome, Vitest, Playwright, `.nvmrc` (24).
   - **TypeScript 7 vs 6.** Decided by one check: `tsc --noEmit` plus the Vite and TanStack
     Router plugins and Biome work with TS 7. Otherwise pin 6.x. The decision is recorded in
     DECISIONS.
3. **App shell.**
   - The sidebar with all 8 sections, routing, and the light/dark/system theme.
   - Sections not yet built show an honest "Available in a later version" state, with no fake
     controls.
   - The shell includes one real, working element: an **engine status** indicator ("Analysis
     engine: loading / ready (DuckDB v1.4.3) / failed: reason").
4. **Engine loader (production version of the spike).** No feature code beyond the loader.
   - `public/sw.js`: an engine route with an SRI check and an `engine-v1` cache.
   - `src/engine/duckdb/loader.ts`:
     - opens with the `castBigIntToDouble: false` and `castDecimalToDouble: false` options
     - sets `custom_extension_repository` to the same origin
     - times out **every** load stage, since M0 showed a CSP block can hang silently
     - sends progress events
   - `scripts/vendor-duckdb-ext.ts`: at build time it fetches the parquet extension for the
     pinned DuckDB version and **fails the build** on a SHA-256 mismatch.
5. **Headers.** `public/_headers` with the exact CSP from ARCHITECTURE §10.1, minus
   `style-src 'unsafe-inline'` if the shell runs without it.
   - `scripts/serve-dist.ts` serves `dist/` with the `_headers` applied, for local E2E runs.
     `vite preview` does not apply `_headers`.
6. **Tests.**
   - Unit tests: the loader's stage timeouts, and parsing of `_headers`.
   - Playwright smoke test on the production build with enforced headers:
     - the shell renders and the engine reaches "ready"
     - **zero CSP violations**
     - every request goes to an allowlisted source
   - The same test runs with WebGPU unavailable, which seeds NFR-AI-001.
7. **CI** (GitHub Actions):
   - `biome ci`, typecheck, Vitest, build
   - the dist file-size check (< 24 MiB)
   - `npm audit --omit=dev`
   - the Playwright smoke test on Chromium
8. **Deployment.** The user creates the Cloudflare Pages project **`datamind-analytics`**
   (checking that the slug is available) and connects the GitHub repo (production = `main`,
   previews for PRs). Pages settings are build command `npm ci && npm run build`, output `dist`,
   and the env vars `NODE_VERSION=24.19.0` and `SKIP_DEPENDENCY_INSTALL=1` (ARCHITECTURE §11).
9. **Verification on the real origin.**
   - Run the Playwright smoke test against the preview URL and the production URL: headers
     present, engine ready under the enforced CSP (cold and warm), parquet extension loaded,
     zero violations.
   - Repeat it manually in Edge on this laptop.
10. **Docs.** ROADMAP status, DECISIONS (TS version, pages.dev measurements), and the
    `CLAUDE.md` commands.

**Progress (2026-12-15 to 2026-12-16): all steps done, exit criteria met**

| Step | State | Evidence |
|---|---|---|
| 1 Repository | **Done.** Audit clean (no secrets, emails, names, machine name, user paths, datasets or model files). First commit `0a589d9` on `main`, 67 files, no-reply author, MIT (OD-13). | GitHub API: author linked to the account, license detected |
| 2 Scaffold | **Done** on branch `m0b/foundations`. TypeScript 7.0.2 (OD-2). | `tsc --noEmit`, `biome ci` |
| 3 App shell | **Done.** 8 sections, honest unbuilt states, theme menu, engine status | E2E, screenshots in both themes |
| 4 Engine loader | **Done**, plus the ADR-019 no-service-worker fallback, a hard-reload claim path, and an explicit download stage for clear SRI errors | 55 unit tests; E2E cold, warm, hard reload, fallback, tampered file |
| 5 Headers | **Done.** Exact §10.1 policy. `'unsafe-inline'` kept for styles, measured (OD-11) | Unit test against §10.1; E2E header checks, including a deep link |
| 6 Tests | **Done.** Local: 8 E2E tests, zero CSP violations, request allowlist (our origin plus the pinned engine path only) | `npm run e2e` |
| 7 CI | **Green on PR #1 and on `main`.** First PR run 57 s on `ubuntu-24.04` (Biome, TS 7, unit, build, audit, smoke tests in Playwright's Chromium). Green on every later PR commit, and on the merge commit `50db650` on `main` (80 s). | GitHub Actions run 49520995783; check runs on `50db650` |
| 8 Deployment | **Done.** The user created the Pages project (Git-connected, production branch `main`, slug `datamind-analytics`). Every PR #1 commit got a preview deployment, and the merge of PR #1 deployed production (`77dd0c19`). The first `main` build, before the merge, failed as expected because `main` had no `package.json`. | Cloudflare check runs |
| 9 Real-origin verification | **Preview verified:** 8 of 8 smoke tests pass on `529d272a.datamind-analytics.pages.dev` with zero CSP violations; cold load 4.3–4.7 s, warm 1.8 s. OD-14 is decided and fixed: hashed assets revalidate by ETag, with no measurable cost (FEASIBILITY §9). OD-15 (a real 404 for missing assets) and OD-16 (Tailwind scans only the app sources) are adopted, and the smoke suite passes 9 of 9 on the preview (FEASIBILITY §9.5). **Production verified on 2026-12-16:** `datamind-analytics.pages.dev` serves all 23 files byte-identical to the verified PR preview, the CSP exactly matches `public/_headers`, and the smoke suite passes 9 of 9 with zero CSP violations (DECISIONS §7). | `DM_BASE_URL` runs, DECISIONS §7, FEASIBILITY §9 |
| 10 Docs | **Done.** Updated for steps 1–9, plus the permanent design, UX and writing standards (UI_UX_SPEC §1, §10, §11; CLAUDE.md) | PR #1 and the M0 completion PR |

**Exit criteria**

- `https://datamind-analytics.pages.dev` serves the shell with the §10.1 headers. The engine
  reaches "ready" there under the enforced CSP with zero violations, verified by automated test
  against the deployed URL.
- CI is green on `main`, and PRs get preview deployments.
- The TS version is decided and recorded.
- The spike results are committed, and FEASIBILITY.md matches them.

### M1 — Ingestion and Data Library

**Scope**

- Ingest worker: magic bytes, limits, ZIP pre-check, encoding detection, CSV dialect detection,
  and SheetJS sheet and region detection.
- DetectionReport and ImportSpec (Zod, versioned).
- Import wizard (Detect → Review → Confirm) with blocking `needsDecision` items.
- Staging as text, typed projection, failure capture, Parquet v1 with `_dm_row_id` and
  `_dm_src_ref`.
- Original stored write-once with SHA-256.
- Dexie schema v1. Commit protocol. Single-writer lock.
- Data Library list and dataset detail (Schema, Versions, Import spec, Audit).
- Semantic roles with overrides.
- Fixture generator and the fixture catalog (TESTING_STRATEGY §4), including a **text-heavy
  fixture** that checks the Large-tier memory bound (ARCHITECTURE §9.2).
- **Limits module** (`limits.ts`) with the single set of tiers and hard limits, and the cheap
  XLSX `<dimension>` read before a full parse.
- **Sample datasets.** 2–3 bundled synthetic datasets, imported through the normal pipeline and
  always labelled "Sample data (synthetic)".
- **Overview v1.** Recent datasets, an import call-to-action, and the samples. KPI and quality
  cards come in M4, and Insights in M6.
- Storage messaging: persistence state, and an "export a backup" prompt after the first import
  (export itself ships in M4; until then the prompt explains the eviction risk only).

**Exit criteria**

- Every fixture imports as expected, or fails with its documented error.
- Replay of each ImportSpec reproduces the row checksum, and the golden-vector checksum test
  passes.
- Files at each Large-tier bound import; files over a bound are rejected before a full parse.
- The import E2E passes in Chromium and Firefox. WebKit runs as best-effort.
- E2E: drop a file → review → dataset exists after a page reload.
- Import benchmarks recorded.

**Progress (2026-12-22 to 2026-12-26): implementation & verification complete on `feat/m1-data-ingestion` (pending PR review)**

| Step | State | Evidence |
|---|---|---|
| Visual direction & shell fixes | **Done.** IBM Plex Sans, JetBrains Mono, Deep Mineral Teal (`#006869` / `#57BEBE`), responsive/focus/token fixes | `shell.spec.ts`, `DECISIONS.md` ADR-026 |
| Foundations, limits, storage & Worker | **Done.** Approved limits in `src/engine/limits.ts`, Dexie v1, OPFS atomic move/copy, Web Lock, dedicated ingest worker + lazy SheetJS | `tests/browser/storage.test.ts`, `ingest-worker.test.ts` |
| DuckDB engine, sidecars & `dm-rowsha256-v1` | **Done.** 200-col sliced projection, NULL-prefiltered sidecar, strict validation, replay/verify parity | `sql-compiler.test.ts`, `checksum.test.ts`, `pipeline.test.ts` |
| Import Wizard, Data Library & Overview v1 | **Done.** 3-step wizard, blocking decisions, virtualized grid, condition-5 refcounted GC, 3 synthetic samples, genuine local Overview | `import.spec.ts`, `samples.spec.ts` |
| Fixture catalog, benchmarks & Pages preview | **Done.** `49/49` fixture tests, `165/165` unit tests, 6 real-browser benchmarks incl. `U5` & `5M × 12` CSV (`2026-12-26-m1.json`), `24/26` E2E (`2` Chromium-only skips) on `64012caf.datamind-analytics.pages.dev` (`U2`, `U3`) | `FEASIBILITY.md` §10, `DECISIONS.md` §7–8 |

### M2 — Profiling and data quality report

**Scope**

- Column profiler (SQL).
- Issue detectors (FR-DQ-002) with severity and examples.
- Quality report view and HTML/Markdown/JSON/CSV export.
- Oracle-generated expected profiles.

**Exit criteria**

- Profiles match the oracle within tolerance on all fixtures.
- Each issue type is triggered by its fixture, and the clean fixture is issue-free.

**Progress (2026-12-29): implemented & verified on `feat/m2-data-quality` (details in [M2_PROFILING.md](M2_PROFILING.md))**

| Step | State | Evidence |
|---|---|---|
| Schemas, `EvidenceRecord` v1 & Dexie v2 | **Done.** `ProfileReportSchema`, `EvidenceRecordSchema`, Dexie `v1 -> v2` migration (`profiles` + `evidence`), GC cleanup, cancellation isolation | `specs.test.ts`, `schema.test.ts`, `tests/browser/profiling.test.ts` |
| Python oracle & M2 quality fixtures | **Done.** `tests/oracle/generate.py` (`m2_profiles.json` across 5 fixtures), `quality_clean_baseline.csv` (0 issues), `quality_comprehensive.csv` (all 15 detectors) | `tests/oracle/expected/m2_profiles.json`, `fixtures.test.ts` (`51/51`) |
| SQL profiling engine, detectors & exporters | **Done.** `<= 25`-col batching, collision-safe hash+equality duplicate verification, auto-identifier + user composite key checks, explicit `asOfDate`, deterministic 100k stride sampling + HLL distinct on `> 1M` rows, JSON/CSV/Markdown/HTML exports | `detectors.test.ts`, `export.test.ts`, `profiler.test.ts` (`190/190` unit tests) |
| Quality tab UI, benchmarks & verification | **Done.** Quality tab in Dataset Detail, SVG/CSS histogram ("View as table") & frequency bars, row jump to Data tab, factual summary (no arbitrary quality score), benchmarks on `100k`, `1M`, `5M` CSVs (`10.2s` / `35.1s` / `56.5s`, `< 16 MiB` heap, 0 CSP violations) | `FEASIBILITY.md` §11, `DECISIONS.md` ADR-027, `tests/e2e/quality.spec.ts` |

### M3 — Cleaning Studio and versioning

**Scope**

- Step catalog (DATA_INTEGRITY §6) compiled to SQL.
- Previews and impact.
- Risk-classed approval enforced in the engine.
- Versions, undo and redo, mid-recipe edit (branch replay), audit log, full-row version checksums (`dm-rowsha256-v1`).
- Export of cleaned data as CSV, XLSX or Parquet with formula-injection escaping.

**Exit criteria**

- Property tests pass: apply → undo restores the checksum, steps preserve `_dm_row_id`, and no
  rows are lost without a high-risk approval.
- E2E: the remove-duplicates flow requires confirmation and shows the exact row delta.

### M4 — Query engine, Data Explorer, evidence, workspace export

**Scope**

- QuerySpec and compiler, with safe numeric conversion at the JS boundary.
- Explorer: Table, Summary, Group & Pivot, Chart.
- Analytics: descriptive statistics, distributions, correlations, time series, trend test,
  period comparison, contribution, outliers.
- EvidenceRecord and inspector. Saved analyses.
- `kpi_summary` and the Overview KPI and quality cards.
- Chart system: ECharts wrapper, palette validated with the dataviz workflow, "view as table".
- **Workspace export and import v1.**
- Storage settings: usage (the app's own accounting), persistence, delete.

**Exit criteria**

- Every analysis matches the Python oracle.
- Every result has a schema-valid evidence record.
- An exported workspace re-imports into a clean profile with identical checksums.

### M5 — Dashboards v1

**Scope**

- DashboardSpec.
- Auto-generation from roles, with the reason for each visual.
- KPI cards with polarity-aware deltas.
- Line, area, bar, scatter, histogram, table and heatmap visuals.
- Filters and date range.
- Edit and view mode with react-grid-layout and keyboard support.
- Save and reopen.
- PNG and CSV export per visual. The dashboard prints to PDF through the browser's print
  dialog with a print stylesheet; DataMind does not generate PDF files itself.

**Exit criteria**

- Auto-dashboards on 3 fixture datasets pass a rule check: no sums of ratios or IDs, every axis
  labelled.
- E2E covers create, edit, save, reload and export.
- axe-core clean.

### M6 — AI Advisor v1

**Scope**

- LLM worker and WebLLM provider.
- Model management UI: probe, tier recommendation, consent, download progress, delete.
- Controller state machine with the LLM-call accounting (AGENT_DESIGN §4). Tool registry with
  the **12** v0.1 tools. Playbooks with tool budgets.
- Interpret, PlanLLM and Narrate schemas. The grammar schemas carry no length or count keywords;
  Zod enforces those after decoding (AGENT_DESIGN §6, measured in M0).
- Provider robustness from M0: strip the leading think block, handle `device.lost` (switch to
  Guided Ask, no automatic reload), one model at a time behind a Web Lock, and the model loads
  only on an explicit user action (AGENT_DESIGN §14, R23).
- Verifier: numbers, kinds, causal wording, links.
- Run trace. Conversation history.
- Guided Ask, deterministic narrator, Auto-Insights (computed and cached per version), and the
  Overview Insights card.
- Prompt-injection defenses.
- Eval harness with a baseline report.

**Exit criteria**

- Controller unit tests with the Fake provider cover every state transition.
- The injection suite produces 0 successes.
- An eval baseline is recorded for Standard and Quality where the hardware allows, with the
  device named. Without a stable device, the report says so (ADR-018).
- On a machine without WebGPU, Guided Ask produces the same evidence for the same intent.
- **The full v0.1 E2E suite passes with WebGPU unavailable** (NFR-AI-001).
- A Fake-provider test simulates `device.lost` mid-question: the answer falls back to Guided Ask
  and no further LLM call is made.
- Eval runs on the development laptop record GPU resets per run (U17).

### M7 — Reports v1, hardening, and the v0.1 release

**Scope**

- Report builder and exports.
- About and Privacy page listing the hosts.
- Error-state review.
- Performance pass against the NFR-PERF targets.
- Accessibility audit.
- Interrupted-job recovery.
- Self-host the WebLLM model libraries (pinned by hash), and remove
  `raw.githubusercontent.com` from the CSP.
- **Tier gate.** Guided Ask is the default entry (ADR-018). Free-text Ask becomes the default
  only for a tier that reaches intent accuracy ≥ 85% and column-mapping accuracy ≥ 80% on the
  eval set, on a named device class. Otherwise free text stays opt-in and labelled
  "Experimental".
- README with requirements and limitations.

**Exit criteria**

- The v0.1 definition of done (§3) is fully met on the production URL.

### After v0.1

| Milestone | Scope |
|---|---|
| M8 Advanced analytics | Segmentation (k-means), OLS regression with inference, logistic regression and decision tree classification, time-series anomalies (augurs MSTL), forecasting (ETS + baseline + backtest), what-if. Starts with a spike comparing JS/WASM against a lazy-loaded Pyodide for accuracy, size and speed (ADR-011). Oracle tests for everything. |
| M9 Dataset replacement and comparison | FR-VER-001/002: column matching, recipe replay with review, comparison report |
| M10 Dashboards v2 | Cross-filtering (FR-DB-007), more visuals, layout templates, richer export |
| M11 Agent v2 | Later tools, AI-drafted dashboards (with confirmation), optional Ollama provider, eval expansion, possible 8k context on capable GPUs |
| M12 Platform | PWA offline (extend the M0 engine service worker to cache the app shell), cross-origin isolation and threaded DuckDB if the M0/M4 benchmarks justify it (ADR-012), read-only SQL console |

## 3. Definition of a successful first end-to-end version (v0.1)

All of the following are verified on the **public URL `https://datamind-analytics.pages.dev`**
in current Chrome or Edge (AI path) and current Firefox (non-AI path). Safari is best-effort
(NFR-COMP-001).

1. **Import.** A user with no technical knowledge imports a messy multi-sheet XLSX and a
   semicolon-delimited windows-1252 CSV. They resolve every ambiguity in the preview, and the
   originals are stored with verifiable SHA-256.
2. **Quality.** A data quality report lists issues with counts, examples and row references,
   and exports to HTML.
3. **Cleaning.** The user applies at least: trim, category standardization, type cast with
   failures listed, and duplicate removal with confirmation. Each produces a version. Undo and
   redo work. The audit log is complete. Every version replays to the same checksum.
4. **Explore.** Group-by, filters, correlation and time-series trend give results identical to
   the oracle, each with an inspectable evidence record.
5. **Dashboard.** An auto-generated dashboard, after edits, saves and reloads after a browser
   restart. Each visual exports as PNG and CSV, and the dashboard prints to PDF through the
   browser's print dialog.
6. **Advisor.** On a WebGPU machine, questions such as "Why did revenue decrease last quarter?",
   "Which products perform best?" and "Find unusual changes" give answers that meet these
   conditions:
   - every number is verified against cited evidence
   - claims are typed
   - causal wording is labelled as hypothesis
   - an unanswerable question is declined with a reason

   On a non-WebGPU machine, Guided Ask produces the same evidence, and the **entire v0.1 E2E
   suite passes with WebGPU unavailable** (NFR-AI-001). AI is an addition, not a dependency.
7. **Privacy.** The automated E2E privacy test passes: no request goes to a non-allowlisted host,
   and no request contains dataset content.
8. **Persistence.** The workspace survives a browser restart. Export to `.datamind` and import
   into a fresh browser profile reproduce all datasets, versions, dashboards and conversations
   with identical checksums.
9. **Quality bar.**
   - CI green
   - engine line coverage ≥ 90%
   - zero serious or critical axe violations on primary screens
   - the design review (UI_UX_SPEC §11) passed on every primary screen, with no em dashes in
     user-facing text
   - NFR-PERF targets met or deviations documented in DECISIONS
10. **Honesty.** No placeholder features are visible. Limits (dataset size, hardware, model
    download, persistence) are stated in the UI and README.
