# M1 plan: ingestion and Data Library

**Status (2026-12-22):** approved with conditions. Not started.

This is the handoff for whichever agent builds M1. It holds:
- where the work stands
- the first actions, in order
- the product owner's approval conditions, word for word
- the approved plan
- the definition of done
- the original M1 brief

`AGENTS.md` and `CLAUDE.md` apply throughout.

## 1. Where things stand

- **M0 is done.** Every exit criterion was verified on production on 2026-12-16 (`docs/ROADMAP.md`,
  `docs/DECISIONS.md` §7). PR #1 was merged into `main` as `50db650`.
- **The M0 completion docs come first.** They are on the branch `docs/m0-complete`, and this file
  arrives on `main` with them. The product owner made merging that branch a precondition of M1
  (condition 1 in §3).
- **Nothing of M1 exists yet.** No `feat/m1-data-ingestion` branch, no M1 code, and none of the
  M1 dependencies installed.
- **The plan is approved.** Claude Code wrote the plan in §4, and the product owner approved it
  with the conditions in §3.
  - Don't propose it again: follow it.
  - If something forces a deviation, explain it and wait for approval before you act.

## 2. First actions, in order

Each step ends at a gate. Report, then wait for the product owner.

1. **Check the prerequisites.**
   - Run `git fetch origin`, then confirm three things:
     - `docs/m0-complete` is merged into `origin/main`.
     - The `ci` check is green on that merge commit.
     - The production deployment of that commit is live at `https://datamind-analytics.pages.dev`.
   - Docs-only commits leave every built file byte-identical (OD-16, `docs/FEASIBILITY.md` §9.5).
     So production should serve the same app files that were verified on 2026-12-16. Run the smoke
     suite against it: `DM_BASE_URL=https://datamind-analytics.pages.dev npm run e2e`.
   - If the branch is not merged, stop and give the product owner the steps:
     1. Open `https://github.com/massabibrahim13/DataMind/pull/new/docs/m0-complete`.
     2. Create the pull request.
     3. Wait for the checks to go green.
     4. Merge.
2. **Create the branch** `feat/m1-data-ingestion` from the updated `origin/main`.
3. **Run the design review before any M1 screen is built** (condition 3). Send the product owner
   one report, then stop. Don't change the interface, install packages or commit until they approve
   a visual direction. The report has three parts:
   1. **The existing shell, reviewed against `docs/UI_UX_SPEC.md` §11.**
      - Cover Overview, the placeholder sections and Settings, in light and dark themes, at 1440,
        1024, 768 and 375 px.
      - Points already noted in the M0 production screenshots:
        - "SHA-256" wraps across two lines.
        - The Overview has a large empty area.
        - The typeface (Inter) and the accent (`oklch(0.5 0.16 262)`) were never formally
          reviewed.
   2. **Three typeface options and three restrained accent colour directions.**
      - Explain how suitable each is for data tables, import previews, analytical dashboards, and
        accessibility and readability.
      - Typeface constraints:
        - OFL or a similarly permissive licence.
        - Self-hostable through an `@fontsource-variable` package (no third-party font requests,
          `font-src 'self'`).
        - Tabular figures (`tnum`).
        - Clear 1/l/I and 0/O distinctions.
        - Latin and Latin-extended subsets within the size budget (§3.3).
        - State a monospace pairing for SQL, IDs and checksums.
      - Accent constraints:
        - One accent only, and no gradients.
        - Text contrast of at least 4.5:1 and UI-component contrast of at least 3:1, in both
          themes, including the focus ring.
        - Distinct from the status colours (info, warning, danger, success) and from the future
          chart palette (§3.2).
   3. **The options shown in the existing shell.**
      - Use screenshots of the built app (`npm run build`, `npm run serve:dist`).
      - Apply each option as a runtime CSS override, through Playwright `addStyleTag`.
      - Load the preview fonts from a scratch folder outside the repository.
      - None of this changes the repository.
4. **After approval:**
   - Record the decision in `docs/DECISIONS.md` and `docs/UI_UX_SPEC.md` §3.
   - Apply it in one commit, with a note on how the dist size changed.
   - Then work through the six steps in §4.1.

## 3. The product owner's approval conditions (word for word)

Quoted exactly as sent, with its original headings.

I approve the M1 implementation plan and the proposed dependency list, subject to the following conditions.

### 1. M1 implementation

Proceed with the six-step implementation plan.

Create the branch `feat/m1-data-ingestion` from the latest main branch only after PR #1 and its M0 completion documentation have been merged and the production deployment has been verified.

Keep the implementation incremental, with separate commits and passing tests.

Do not merge M1 directly into main.

### 2. Dependencies

Approved, with these requirements:

- Pin exact dependency versions.
- Verify licenses, provenance and compatibility.
- Maintain the package lockfile.
- Keep SheetJS lazy-loaded inside the ingestion worker.
- Include required third-party license notices.
- Do not introduce paid services or external processing of user files.
- Match Apache Arrow to the existing DuckDB-WASM dependency rather than arbitrarily upgrading it.

### 3. Typeface and accent colour review

Before implementing the new M1 screens, conduct a short design review.

Present three typeface options and three restrained accent colour directions.

Explain their suitability for:
- Data tables.
- Import previews.
- Analytical dashboards.
- Accessibility and readability.

Show how the proposed choices would work with the existing application shell.

Do not modify the interface until I approve the visual direction.

### 4. Excel test fixtures

Approved.

Use permissively licensed, Excel-authored XLS and XLSM fixtures.

Record each fixture's source and licence.

Never execute macros or VBA.

If a suitable fixture cannot be verified, document the limitation rather than claiming unsupported compatibility.

### 5. One table per import

Approved.

Store the original workbook once and allow users to import additional sheets as separate datasets without uploading the workbook again.

Ensure source-file references and deletion behaviour are correct.

Do not delete an original workbook while another dataset still references it.

### 6. Data integrity and performance

Retain all existing data integrity requirements.

Pay particular attention to:
- SHA-256 verification.
- Reproducible imports.
- Preservation of original values.
- Failed conversion handling.
- OPFS commit and recovery.
- Storage quota management.
- Cancellation and interrupted imports.

Do not increase approved dataset limits without measurements and documented justification.

### 7. Final implementation requirements

Follow CLAUDE.md and UI_UX_SPEC.md strictly.

No generic AI interface patterns, unnecessary decoration, fake functionality or em dashes in user-facing text.

Run all automated tests, browser tests, security checks and performance benchmarks.

Update the documentation and prepare a pull request for my review.

You are approved to proceed with M1 once the M0 merge and production verification prerequisites are satisfied.

## 4. The approved plan

### 4.1 Implementation steps

Six steps on `feat/m1-data-ingestion`. Commit each step separately, with the tests passing at each.

1. **Foundations.**
   - One `limits.ts` holding the approved tiers and hard limits. Do not change the numbers.
   - Versioned Zod specs: `DetectionReport`, `ImportSpec` v1 and the error codes.
   - Dexie schema v1 with a single default project, and the OPFS layout from ARCHITECTURE §6.
   - The commit protocol: write to `tmp/`, release, move, then one Dexie transaction.
   - On startup, sweep `tmp/` and mark interrupted imports.
   - The Web Locks single-writer lock, with a notice when DataMind is open in another tab.
   - Measure U9 (moving a file after DuckDB writes it) and U2 (storage on the real origin) here,
     first. If moving fails, the commit protocol falls back to copy and delete.
2. **Ingest worker.**
   - Copy the file into OPFS while computing a streaming SHA-256. The original is written once
     and never modified.
   - Detect the format from its bytes, not the extension, and warn when the extension doesn't
     match.
   - Check ZIP files for zip bombs, and read an XLSX sheet's size (`<dimension>`) with
     `DecompressionStream`, without a full parse (U7).
   - Detect the encoding: BOM, strict UTF-8, UTF-16, and windows-1252 or ISO-8859-1 candidates,
     with a user override.
   - Detect the CSV delimiter, quoting, header rows and junk rows above the header, each with a
     confidence level. Cross-check with DuckDB `sniff_csv`. Low confidence becomes a choice the
     user must make.
   - For Excel, use SheetJS to:
     - list the sheets
     - detect tables and header rows
     - combine multi-row and merged headers
     - flag merged data cells, hidden rows, and formulas without cached values
   - Convert Excel dates with our own code (the 1900 and 1904 date systems). Use
     `bookVBA: false`: VBA is never read or run.
3. **Engine import.**
   - Stage every value as text first (all VARCHAR). DuckDB's reject tables (`store_rejects`)
     capture ragged rows. Excel tables are staged through Arrow.
   - Then apply a typed projection compiled from the ImportSpec:
     - `TRY_CAST` and `try_strptime`
     - locale-aware numbers, `%` and currency
     - `(1,234)` negatives
     - declared date formats
   - Values that fail conversion keep their original text in a sidecar file.
   - Every row gets `_dm_row_id` (its source order) and `_dm_src_ref`, a source reference such as
     `Sheet1!A15` or a line number.
   - Version v1 is written as Parquet to OPFS, with its full-row checksum (`dm-rowsha256-v1`, plus
     a golden-vector test).
   - Replaying the ImportSpec on the stored original must reproduce that checksum.
   - Use the M0 engine through `getLoadedEngine()`, with one DuckDB instance only.
4. **UI** (after the visual direction is approved).
   - **Import:** a full-page workflow at `/library/import` with three steps: Choose, then Review,
     then Confirm.
     - **Review:**
       - interpreted and raw preview
       - sheet and table picker
       - header-row control and editable column names
       - per-column type and conversion-failure counts
       - encoding and delimiter overrides
       - blocking decisions at the top
     - **Confirm:**
       - the summary from the brief: file, sheet, columns, estimated rows, size tier, warnings,
         settings
       - then progress by stage, with Cancel
   - **Data Library:**
     - A list showing name, source file, format, rows, columns, import date and warnings.
     - A dataset page with these tabs:
       - Data (a virtualized grid paged by the engine)
       - Columns
       - Import settings
       - Versions and integrity check, with a "Verify" action
       - Activity
     - Remove a dataset with an explicit confirmation.
   - **Storage:** the storage footer from the UI spec, a persistence request with an explanation,
     and the eviction-risk note after the first import.
5. **Samples and Overview v1.**
   - Three seeded synthetic datasets: retail sales (CSV), customers (CSV) and financial
     transactions (a two-sheet XLSX).
   - They're imported through the normal pipeline and always labelled "Sample data (synthetic)".
   - Document each one's schema and known reference values in `docs/SAMPLES.md`, and check them
     with tests.
   - **Overview v1:**
     - a welcome area and an import call to action
     - the dataset count and recent datasets
     - recent activity from the real audit log
     - the samples and links to sections
     - no KPI cards
6. **Verification.**
   - The full test suite, plus Firefox in CI, with WebKit as best effort.
   - Benchmarks.
   - The `docs/UI_UX_SPEC.md` §11 design review on the Pages preview.
   - Documentation.
   - Then a pull request for the product owner's review. Never merge it.

### 4.2 Files and components

| Area | New | Modified |
|---|---|---|
| Engine (no React, runs in Node) | `src/engine/limits.ts`; `src/engine/ingest/` (specs, format detection, zip, encoding, CSV dialect, Excel regions and dates, type inference, names, errors, spec-to-SQL compiler, checksum, pipeline); `src/engine/storage/` (Dexie schema, OPFS and commit, lock, quota) | none |
| Worker | `src/workers/ingest.worker.ts` plus a typed client | none |
| UI | `src/features/import/`, `src/features/library/`, `src/features/overview/`; new routes `library.import` and `library.$datasetId`; shadcn components added to `src/ui/` (dialog, tabs, select, tooltip, input, progress) | `routes/index.tsx`, `routes/library.tsx`, `app/shell.tsx` (storage footer), `app/sections.ts` |
| Data and scripts | `public/samples/` and a README; `scripts/fixtures/generate.ts`; `tests/fixtures/data/**` with `*.expect.json` | `package.json`, and `.gitignore` if needed |
| Tests and CI | `tests/engine/`, `tests/browser/`, `tests/e2e/import.spec.ts`, `tests/e2e/library.spec.ts` | `vitest.config.ts`, `playwright.config.ts` (Firefox, WebKit), `ci.yml`, `security-policy.test.ts` (SheetJS allowed only in the worker) |
| Docs | `docs/SAMPLES.md` | ROADMAP, DECISIONS, REQUIREMENTS status, FEASIBILITY (benchmarks), TESTING_STRATEGY, README, the commands in `CLAUDE.md` |

### 4.3 What to reuse

- **Engine:** the M0 engine loader and its single DuckDB instance, with parquet already loaded,
  through `getLoadedEngine()`. Do not add a second engine.
- **Shell and UI:**
  - the shell, sidebar and routes
  - the `PageHeader` and `Panel` components
  - the button and dropdown components
  - the design tokens
- **Tests:**
  - the E2E helpers (the CSP violation monitor and the request allowlist)
  - the `serve-dist` server
  - the header tests and the CI workflow

### 4.4 Dependencies (approved)

Pin exact versions. Recheck each package's licence, provenance and maintenance at install time,
and keep `package-lock.json` up to date. Record the required third-party licence notices.

**Runtime:**

| Package | Licence | Why | Where it loads |
|---|---|---|---|
| `xlsx` 0.20.3, from the `cdn.sheetjs.com` tarball (never the npm registry package) | Apache-2.0 | Excel parsing (ADR-007) | Ingest worker only, lazy |
| `dexie` 4.4.x | Apache-2.0 | Metadata (ADR-006) | Main thread |
| `zod` 4.x | MIT | Versioned specs | Main thread and worker |
| `comlink` 4.4.x | Apache-2.0 | Worker RPC | Both, about 1 KB |
| `hash-wasm` 4.x | MIT | Streaming SHA-256. WebCrypto can't hash a 400 MB file without loading it all into memory. Check that it runs under `'wasm-unsafe-eval'` with no CSP change. | Worker |
| `@tanstack/react-virtual` 3.x | MIT | Virtualized data grid | Library route |
| `apache-arrow` 17.0.0 | Apache-2.0 | Excel staging into DuckDB. It is already installed as DuckDB's own dependency (`^17.0.0`). Pin it as a direct dependency at the version DuckDB-WASM uses; do not upgrade it. | Worker and engine |

**Dev only:** `fast-check` (MIT), `@axe-core/playwright` (MPL-2.0), and `@vitest/browser-playwright`
(MIT, for real-browser tests of OPFS, Dexie and the worker).

**Not used, though the architecture lists some of them:**
- `chardet`: detection only needs the encodings FR-ING-003 lists.
- `fflate`: the browser's built-in `DecompressionStream` covers the sheet-size read.
- Papa Parse: DuckDB's reader plus a small sampling tokenizer cover CSV.
- TanStack Table and Query: not needed before Explorer.
- `dexie-react-hooks`: Dexie's built-in `liveQuery` covers it.

Any other dependency needs the product owner's approval first.

### 4.5 Decisions already made

1. **Plan and dependencies:** approved as listed.
2. **Typeface and accent:** reviewed before the M1 screens are built (§2, step 3).
3. **Excel fixtures (`.xls`, `.xlsm`):**
   - Use permissively licensed, Excel-authored files, for example Apache POI's test data
     (Apache-2.0).
   - Record each file's source and licence next to it.
   - This laptop has neither Excel nor LibreOffice.
   - If no suitable fixture can be verified, document the limitation and do not claim the format.
4. **One table per import:**
   - Importing another sheet of the same workbook reuses the stored original, without uploading
     it again.
   - An original is deleted only when no dataset references it any more.

### 4.6 Risks and compatibility

| Risk | Mitigation |
|---|---|
| M1 is the largest milestone so far | Six steps, each committed with its tests, and working software at every step |
| Moving a file after DuckDB writes it (U9) and storage on the real origin (U2) are unmeasured | Measured first, in step 1. The commit protocol falls back to copy and delete if moving fails. |
| The parquet extension may not load in DuckDB's Node build (U8) | Node builds exist (`duckdb-node-blocking.cjs`, `duckdb-node-eh.worker.cjs`). If parquet doesn't load there, Parquet-dependent tests move to real-browser tests. |
| Firefox and WebKit (U3, U4) are untested | Firefox blocks CI, as the exit criteria require. WebKit is non-blocking. Locally, Playwright's Firefox goes on D: (about 90 MB). |
| Long text could break the size limit for accepted files (U5) | The text-heavy fixture measures this. If the bound must drop, that needs the product owner's approval. |
| The cheap Excel sheet-size read is unproven (U7) | Measured in step 2. If it fails, the file-size and full-parse limits still apply. |
| CSV line references are wrong when quoted fields contain line breaks | References are exact when there are none. Otherwise rows are referenced by record number, and the UI says so. List it as a known limitation if it holds. |
| windows-1252 and ISO-8859-1 are nearly indistinguishable | Low confidence becomes a user choice, and the preview shows the garbled characters so the user can tell |
| Memory use when parsing Excel, and cancelling a parse | A new worker for each parse. Cancel terminates it, and the commit protocol leaves no partial data. |
| `hash-wasm` under our CSP | Should run under `'wasm-unsafe-eval'`. Measured in step 2, with no CSP change. |
| Initial JS budget (350 KB gzip; 144 KB now) | Import, library and SheetJS are lazy chunks, checked by the build |
| One shared, single-threaded DuckDB | While an import runs, other queries wait. The UI shows this, which matches the current design. |
| `.xls` and `.xlsm` with VBA need real Excel-authored fixtures | §4.5, decision 3. No format is claimed until a real fixture passes. |

### 4.7 Testing strategy

- **Unit (Node):**
  - detection, type inference and ambiguity
  - the spec-to-SQL compiler
  - date serials, ZIP checks and limits
  - names, error messages and Zod schemas
  - the checksum golden vector
  - property tests (fast-check) for names and parsing
- **Engine integration (Node DuckDB):** every fixture's staging, typing, rejects, failure capture,
  checksum and replay, checked against its `*.expect.json`.
- **Browser integration (Vitest browser mode):**
  - OPFS commit, Dexie and the worker
  - fault injection between the file write and the commit
  - quota errors
  - sweeping interrupted imports
  - the single-writer lock
- **E2E** (Edge locally; Chromium and Firefox in CI; WebKit best effort):
  - A CSV import and an Excel import, sheet choice, blocking ambiguity, and correcting names
    and types.
  - The dataset survives a reload, and its integrity verifies.
  - Removing a dataset, with confirmation, leaves the other datasets intact. Cancelling an import
    leaves nothing behind.
  - Corrupt and oversized files produce clear errors. The samples import.
  - The privacy test: no request outside the allowlist during an import.
  - axe checks on the new screens, and every M0 smoke test.
- **Fixtures:**
  - The `docs/TESTING_STRATEGY.md` §4 catalog, built by a seeded generator.
  - Large and boundary files are generated on D: and never committed.
- **Benchmarks:**
  - the 100k × 20 CSV target (NFR-PERF-003)
  - the size-tier boundary files
  - the text-heavy fixture
  - all recorded in `docs/FEASIBILITY.md`

## 5. Done means

- **The exit criteria.** All of them in `docs/ROADMAP.md` (M1) are met.
- **The brief's definition of done.** All ten points (Appendix A, section 15) work on the Cloudflare
  Pages preview, with no paid APIs, no paid hosting, no external upload of user data, and no
  WebGPU or model.
- **The brief's after-implementation list** (Appendix A, section 14): every check has been run
  and its real result recorded, including the known limitations.
- **The milestone workflow** in `CLAUDE.md`, steps 4 to 8.
- **A pull request for review.** Open it only after every check passes. Never merge it.

## 6. After M1

M2 to M7 follow `docs/ROADMAP.md`, one milestone at a time. Each starts the same way:
1. Read the docs and the code.
2. Propose a short plan.
3. Wait for the product owner's approval.

Approving M1 does not approve M2.

## Appendix A: the M1 brief (word for word)

The product owner sent this brief after M0's production verification. The headings are demoted
two levels to fit this document. The wording is unchanged.

### DATAMIND M1: UNIVERSAL CSV AND EXCEL DATA INGESTION

We are beginning Milestone M1 of DataMind.

Your task is to implement a reliable, user-friendly data ingestion system that allows users to upload CSV and Excel files, inspect how they are interpreted, correct import settings and save datasets to their local Data Library.

This is a foundational feature. Data ingestion must be reliable because every subsequent feature, including cleaning, analytics, dashboards and the AI Advisor, depends on it.

Do not treat this as a basic file upload form.

#### 1. FIRST: INSPECT THE PROJECT

Before making changes, read:

- CLAUDE.md
- docs/PRODUCT_BRIEF.md
- docs/REQUIREMENTS.md
- docs/ARCHITECTURE.md
- docs/DATA_INTEGRITY.md
- docs/UI_UX_SPEC.md
- docs/ROADMAP.md
- docs/TESTING_STRATEGY.md
- docs/DECISIONS.md
- docs/FEASIBILITY.md, if present

Inspect the actual implementation from M0.

Understand:
- Existing application structure.
- Existing sidebar and navigation.
- Current DuckDB-WASM integration.
- Engine loading and worker architecture.
- Existing browser storage implementation.
- Security policies and CSP.
- Existing tests and CI configuration.
- Approved libraries and dataset size limits.

Do not duplicate existing functionality.

#### 2. GIT WORKFLOW

Start from the latest verified main branch.

Create a separate feature branch:

feat/m1-data-ingestion

Do not commit M1 implementation directly to main.

Preserve all working M0 functionality.

Do not make unrelated architectural changes.

#### 3. CORE IMPORT CAPABILITIES

Support:

CSV:
- Different delimiters, including comma, semicolon and tab.
- UTF-8 and other reasonably common encodings.
- Quoted fields and escaped characters.
- Different line endings.
- Files with or without headers.
- Unusual header positions.
- Blank rows and columns.
- Inconsistent whitespace.
- Large files within the approved limits.

Excel:
- XLSX workbooks.
- Multiple worksheets.
- Sheet selection.
- Detection of potential data tables.
- Header row selection.
- Multi-row headers where supported.
- Blank rows and columns.
- Merged cells and structural irregularities.
- Formula cells, with their handling clearly documented.
- Read-only handling of macro-enabled files.
- Never execute macros.

Legacy XLS support must follow the documented architecture and approved library capabilities. Do not claim support for a format unless it has been tested.

#### 4. INTELLIGENT IMPORT DETECTION

Implement an import pipeline that automatically:

1. Detects the file format using its contents, not just its extension.
2. Detects CSV delimiters and encoding.
3. Identifies potential header rows.
4. Identifies potential data tables.
5. Detects column names.
6. Infers likely column data types.
7. Identifies ambiguous dates and numeric formats.
8. Detects structural irregularities.
9. Estimates the size of the resulting dataset.
10. Produces a structured import report.

Do not silently guess when an interpretation is ambiguous.

For example, a date such as 03/04/2025 could mean March 4 or April 3.

Let the user resolve important ambiguities before finalizing the import.

#### 5. IMPORT PREVIEW AND REVIEW

Build a proper import preview.

The user should be able to:

- Preview the first rows of the detected table.
- Select an Excel worksheet.
- Change the detected header row.
- Correct column names.
- Review inferred column types.
- Change column types where appropriate.
- Adjust CSV delimiters and encoding when necessary.
- Review import warnings.
- Confirm or cancel the import.

Show a useful summary before importing:

- File name.
- Selected worksheet, where applicable.
- Number of detected columns.
- Estimated row count.
- Inferred column types.
- Detected warnings.
- Import settings.

The interface must remain understandable to non-technical users.

#### 6. DATA INTEGRITY

These are mandatory requirements.

- Never modify the original uploaded file.
- Calculate and retain the original file's SHA-256 fingerprint.
- Preserve the original file in browser storage.
- Use the approved browser storage architecture.
- Maintain stable row identifiers and source row or cell references.
- Initially preserve source values as text before validated type conversion.
- Retain original text for values that fail conversion.
- Never silently discard malformed records.
- Record import settings and warnings.
- Ensure the import process is reproducible.
- Never overwrite an existing dataset without explicit user action.
- Follow the existing data integrity and versioning specifications.

Imported datasets must be distinguishable from subsequently cleaned datasets. Do not implement destructive cleaning in this milestone.

#### 7. DATA LIBRARY

Implement the Data Library as a real working section.

Users should be able to:

- See imported datasets.
- See dataset names and original filenames.
- See import dates.
- See row and column counts.
- See file formats.
- See relevant import warnings.
- Select a dataset to inspect its contents.
- Remove a dataset with an explicit confirmation.
- Import another dataset.

Provide appropriate empty states and useful instructions for new users.

Persist dataset metadata and imported data so they remain available after closing and reopening the browser.

Follow the approved browser storage and quota handling strategy.

#### 8. BASIC OVERVIEW

Implement the basic Overview functionality assigned to M1.

It should show:
- A useful welcome area.
- Recently imported datasets.
- Number of available datasets.
- Recent activity where meaningful.
- A clear way to upload the first dataset.
- Links to useful sections.

Do not introduce fake analytics, fabricated activity or meaningless KPI cards.

Clearly distinguish real user data from built-in sample data.

#### 9. SAMPLE DATA

Include a small set of carefully prepared synthetic datasets for testing and demonstration.

At minimum:
- A retail sales dataset.
- A customer dataset.
- A financial transactions dataset.

These must have documented schemas and known reference values.

Clearly identify them as sample datasets.

Do not present them as real user uploads.

#### 10. USER INTERFACE AND DESIGN QUALITY

Follow CLAUDE.md and docs/UI_UX_SPEC.md strictly.

DataMind must look and feel like a genuine, professionally designed analytics product.

Important:
- No generic AI SaaS aesthetics.
- No excessive gradients or glowing effects.
- No unnecessary glassmorphism.
- No repetitive nested cards.
- No decorative AI elements.
- Excellent typography and spacing.
- Restrained colours.
- Consistent navigation.
- Beautiful, readable data tables.
- Thoughtful import preview layouts.
- Smooth and intuitive interactions.
- Responsive and accessible design.

Every UI element must have a genuine purpose.

The upload workflow should feel polished and straightforward.

Keep the existing M0 application shell and sidebar structure.

Do not redesign the public marketing landing page in this milestone.

##### Writing requirements

- Never use em dashes in user-facing text.
- Use natural, concise and professional English.
- Avoid generic AI marketing phrases.
- Avoid robotic error messages.
- Explain import problems clearly.
- Give users useful next steps when something goes wrong.

#### 11. PERFORMANCE

Prioritize efficient browser-side processing.

- Use workers where appropriate.
- Avoid blocking the main UI thread.
- Provide progress indicators for longer imports.
- Support cancellation where technically feasible.
- Avoid loading entire large files into memory unnecessarily.
- Handle browser storage quota errors gracefully.
- Do not sacrifice correctness for speed.

Follow the existing approved hard limits.

Do not increase dataset limits without benchmarking and documenting the results.

#### 12. SECURITY

Treat every uploaded file as untrusted.

- Validate file contents and structure.
- Enforce size and resource limits.
- Handle malformed and corrupted files safely.
- Never execute macros.
- Prevent formula execution.
- Avoid arbitrary code execution.
- Protect against malicious spreadsheet content.
- Follow existing CSP and security restrictions.

Do not introduce external services that receive user datasets.

#### 13. AUTOMATED TESTING

Build comprehensive tests covering:

CSV:
- Standard CSV.
- Semicolon-delimited CSV.
- Tab-delimited CSV.
- Different supported encodings.
- Missing headers.
- Unusual header positions.
- Quoted fields.
- Embedded delimiters.
- Empty files.
- Malformed records.
- Duplicate column names.

Excel:
- Multiple worksheets.
- Empty worksheets.
- Different header positions.
- Multi-row headers where supported.
- Merged cells.
- Formula cells.
- Corrupted workbooks.
- Unsupported file types.

Data integrity:
- Original file fingerprint remains unchanged.
- Source values remain available.
- Failed conversions retain original text.
- Row counts match expected results.
- Import can be reproduced.
- Imported datasets survive a browser reload.
- Removing one dataset does not affect others.

Performance and user experience:
- Progress indicators work.
- Errors are understandable.
- Cancellation does not leave corrupted records.
- Storage quota failures are handled.
- The interface remains responsive.

Use synthetic test fixtures with known expected outputs.

Do not claim that a test passes without actually running it.

#### 14. MILESTONE EXECUTION

Work incrementally.

Before implementation, present:
1. Your proposed M1 implementation plan.
2. Files and components you expect to create or modify.
3. Existing components you can reuse.
4. Libraries and dependencies required.
5. Identified risks and compatibility concerns.
6. Your testing strategy.

Then implement M1 systematically.

You may make routine technical decisions within the approved architecture, but pause before making major architectural changes or introducing new external dependencies.

After implementation:

1. Run all unit tests.
2. Run lint and typecheck.
3. Run the production build.
4. Run smoke and E2E tests.
5. Test the actual browser import workflow.
6. Verify persistence after reload.
7. Check the interface against the design standards.
8. Verify M0 functionality remains intact.
9. Update documentation and the roadmap.
10. Record actual test results and known limitations.

Do not merge into main.

Prepare a pull request for review only after all checks pass.

#### 15. DEFINITION OF DONE

M1 is complete when a user can:

1. Open the publicly deployed DataMind application.
2. Navigate to Data Library.
3. Upload a CSV or Excel workbook.
4. Select and review the correct table or worksheet.
5. Inspect and correct import settings.
6. Confirm the import.
7. See the dataset in Data Library.
8. Inspect its imported contents.
9. Close and reopen the browser.
10. Find the same dataset with its integrity verified.

All of this must work with no paid APIs, no paid hosting and no external upload of user datasets.

The application must remain functional without WebGPU or a loaded AI model.

Our objective is a reliable universal data ingestion foundation, not merely a working upload button.
