# DataMind — Architecture

| | |
|---|---|
| Status | v0.3: architecture approved with corrections (M0 review). Browser-only, static hosting. Supersedes the v0.1 server-based proposal (see [DECISIONS](DECISIONS.md) §2). |
| Date | 2026-12-15 |
| Related | [FEASIBILITY](FEASIBILITY.md) (measured M0 results) · [DATA_INTEGRITY](DATA_INTEGRITY.md) · [AGENT_DESIGN](AGENT_DESIGN.md) · [TESTING_STRATEGY](TESTING_STRATEGY.md) |

Figures marked **(measured)** come from the M0 feasibility spikes in
[FEASIBILITY.md](FEASIBILITY.md). They were taken on the development laptop described in §13.
All other figures are documented values or estimates and are labelled as such.

## 1. Architectural drivers

1. **Public on a free `*.pages.dev` subdomain from day one**, deployed from Git. This means
   static hosting with no application server.
2. **No paid AI or hosting.** The model runs in the user's browser (WebLLM on WebGPU).
3. **Datasets stay in the browser.** Processing and storage use the browser's own storage
   (OPFS and IndexedDB).
4. **Deterministic, traceable analytics.** One SQL engine (DuckDB-WASM) plus typed specs. No
   generated code.
5. **AI is optional.** These features are fully functional without WebGPU, without a
   downloaded model, and when the user declines the download:
   - import, quality reports, cleaning, analytics and dashboards
   - reports and workspace export
   - **Guided Ask**, the structured question builder with deterministic narration

   The model only adds free-text interpretation and prose narration on top of the same tools
   (NFR-AI-001).

## 2. What changed from the first proposal

The first proposal was a local-first app: Next.js, FastAPI, Polars, DuckDB, SQLite and Ollama.
The new constraints remove the server. The table below lists every technology that was removed
or replaced.

| Previous choice | Status | Replacement | Reason |
|---|---|---|---|
| Next.js | **Replaced** | Vite + React SPA | Server rendering adds nothing to a static, client-only app. Vite produces plain static assets for Pages. |
| Python + FastAPI backend | **Removed** | Browser workers | No free, always-on, private compute host. All processing moves to the client. |
| Polars | **Removed** | DuckDB-WASM SQL | No maintained browser build. One engine avoids two sets of semantics for nulls, types and dates. |
| Pandas | **Removed** | — | Not needed without Python |
| PyArrow | **Replaced** | Apache Arrow JS (bundled with DuckDB-WASM) | Columnar results move between the engine and the UI |
| DuckDB (native) | **Replaced** | DuckDB-WASM 1.32.0 (pinned) | Same SQL engine, compiled to WebAssembly |
| scikit-learn, statsmodels, scipy | **Replaced** (runtime) / **kept** (dev-only oracle) | `@bsull/augurs` (time series), `ml-matrix`, `ml-kmeans`, selected `@stdlib/*`, plus our own audited implementations | No server. Python stays as a **test oracle** that generates reference values and is never shipped. |
| SQLite (metadata) | **Replaced** | IndexedDB via Dexie | Native browser transactional store |
| Parquet on server disk | **Replaced** | Parquet in OPFS | Same format, stored in the browser's private file system |
| openpyxl, python-calamine, xlrd | **Replaced** | SheetJS Community Edition 0.20.3 (from the vendor CDN) | Reads xlsx, xlsm, xls, xlsb and ods in the browser, with merges and number formats |
| charset-normalizer | **Replaced** | `TextDecoder` (strict) + `chardet` hints | Built into the browser |
| LangGraph | **Removed** | Own typed controller in TypeScript (~1–2k lines) | A small, bounded state machine. Native function calling is unreliable on small models. No dependency benefit. |
| Ollama as default runtime | **Demoted** to optional (L) | WebLLM is the default | Ollama cannot be a hosted service. It is useful only on the user's own machine. |
| Server background jobs, SSE | **Replaced** | Web Workers + a job table in IndexedDB + worker message events | No server |
| Alembic migrations | **Replaced** | Dexie schema versions + versioned spec migrations | — |
| openapi-typescript | **Removed** | — | There is no HTTP API |

## 3. Browser-based vs server-based analytics

| Dimension | Browser-only (chosen) | Server-based (rejected for now) |
|---|---|---|
| Hosting cost | $0 on static hosting with unlimited static bandwidth | Needs always-on compute. Free tiers sleep, have small RAM, or need a card on file. GPU inference is never free. |
| Privacy | The app never sends dataset content over the network, so data stays on the device. The CSP allowlist adds a second line of defence; its limits are in §10.1. | The server holds user data, which brings custody, breach and compliance obligations |
| Security surface | No auth, no multi-tenant storage, no server to compromise. Main risk: the integrity of the static bundle (XSS, supply chain). | Auth, tenancy isolation, upload handling, DoS and secrets management |
| Compute | Limited by the user's device. DuckDB-WASM is single-threaded by default, with a ~4 GB wasm32 memory ceiling. | Scales with server spend. Native multi-threaded DuckDB. |
| Dataset size | A 5M-row, 379 MB CSV imported with a 2.6 GB peak process memory **(measured)**. The limits are in §9.2 and depend on the device. | Bounded only by server resources |
| AI quality | Small open models (0.8B–4B) with a 4k-token default context | Could run larger models, but not for free |
| ML ecosystem | Smaller and less battle-tested in JS. Needs oracle testing. | Mature (scikit-learn, statsmodels) |
| Persistence | Per browser profile. Can be evicted. No sync. Export is essential. | Durable, server-side, accessible from multiple devices |
| Collaboration and sharing | Not possible without a backend. Export files only. | Natural |
| Offline | Possible (PWA) after the first visit and model download | No |
| Operational burden | Close to none | Patching, monitoring, backups, scaling |
| Testing | Harder: browser APIs, workers, WebGPU (not available in CI) | Easier server-side testing |

**Conclusion.** Under the zero-cost and privacy constraints, browser-only is the only
architecture that fully satisfies the requirements. Its costs are a dataset size ceiling,
dependence on the user's hardware, weak model quality on low-end GPUs, and fragile persistence.
These are mitigated through deterministic-first design, explicit limits, and workspace export.
A backend would be justified only for sharing, sync or very large data, and none of those are in
scope ([DECISIONS](DECISIONS.md) ADR-001).

## 4. System context

```mermaid
flowchart LR
  user(["User"]) --> browser
  subgraph browser["User's browser (all data processing and storage)"]
    app["DataMind SPA"]
  end
  pages["Cloudflare Pages<br/>datamind-analytics.pages.dev<br/>app bundle, service worker,<br/>DuckDB parquet extension"] -- "HTML / JS / CSS / fonts / wasm" --> app
  jsd["jsDelivr CDN<br/>DuckDB-WASM engine .wasm<br/>(pinned 1.32.0, SRI-checked by our service worker)"] -- "engine binary" --> app
  hf["Hugging Face + its CDN (*.hf.co)<br/>model weights (opt-in only)"] -- "weights" --> app
  gh["raw.githubusercontent.com<br/>WebLLM model libraries (opt-in only)<br/>(self-hosted from M7)"] -- "wasm kernels" --> app
  ollama["Ollama on localhost<br/>(optional, M11)"] <-. "schema + tool digests only" .-> app
  repo["GitHub repository"] -- "git push → build" --> pages
```

**Privacy.**

- No arrow in the diagram carries dataset content. The app's code never sends file contents,
  cell values, or derived results over the network.
- Every external request is a GET for a static, versioned asset. The receiving host sees the
  user's IP address and user agent, and nothing about their data.
- The CSP `connect-src` allowlist (§10.1) is a second, browser-enforced line of defence. §10.1
  states what it does not cover.

## 5. Component architecture

```mermaid
flowchart TB
  subgraph main["Main thread"]
    ui["UI layer<br/>React 19 · TanStack Router/Query · shadcn/ui · ECharts"]
    ctrl["Agent controller<br/>state machine · tool registry · verifier"]
    svc["Engine client facade<br/>typed RPC to workers"]
  end
  subgraph workers["Web Workers"]
    ing["Ingest worker<br/>magic bytes · encoding · SheetJS · SHA-256 · OPFS writes"]
    duck["DuckDB-WASM worker<br/>import · profile · transforms · queries"]
    ana["Analytics worker<br/>stats · trend tests · ML (later)"]
    llm["LLM worker<br/>WebLLM engine (WebGPU)"]
  end
  subgraph store["Origin storage"]
    idb[("IndexedDB (Dexie)<br/>projects · sources · specs · versions<br/>recipes · evidence · dashboards · chats · jobs")]
    opfs[("OPFS<br/>originals (write-once) · Parquet versions · tmp")]
    cache[("Cache Storage<br/>model weights · engine binary")]
  end
  ui --> svc
  ui --> ctrl
  ctrl --> svc
  ctrl --> llm
  svc --> ing & duck & ana
  ing --> opfs
  duck <--> opfs
  ana <-- "Arrow IPC" --> duck
  svc --> idb
  llm --> cache
  duck -. "engine wasm" .-> cache
```

### 5.1 Layering rules

| Layer | Path | May import | Must not import |
|---|---|---|---|
| UI | `src/app`, `src/routes`, `src/features`, `src/ui` | everything below | worker internals directly |
| Agent | `src/agent` | `src/engine` (types and facade), `src/lib` | React, DOM |
| Engine | `src/engine` | `src/lib`, DuckDB, Arrow, SheetJS (in workers) | React, DOM, `src/agent` |
| Lib | `src/lib` | — | everything above |
| Workers | `src/workers` | `src/engine` | React |

The engine and agent are pure TypeScript and run in Node for tests. All interfaces between
layers are **typed specs**, defined with Zod and exported as TypeScript types:
`ImportSpec`, `Step`, `QuerySpec`, `ToolCall`, `EvidenceRecord`, `DashboardSpec`,
`WorkspaceManifest`.

### 5.2 Threading model

| Thread | Work | Why |
|---|---|---|
| Main | Rendering, routing, controller orchestration (async, light), Dexie metadata | Keeps the UI responsive |
| Ingest worker | Byte sniffing, decoding, SheetJS parsing, hashing, OPFS streaming writes | SheetJS parsing is CPU and memory heavy and must not block the UI |
| DuckDB worker | All SQL: staging, typing, Parquet writes, profiling, transforms, queries | DuckDB-WASM provides its own worker (AsyncDuckDB) |
| Analytics worker | Non-SQL statistics and ML on Arrow data | Isolates heavy JS numeric work |
| LLM worker | WebLLM engine (`WebWorkerMLCEngine`) | Keeps token generation off the main thread |

RPC uses Comlink for our own workers and DuckDB-WASM's AsyncDuckDB API. Every long operation
takes an `AbortSignal` and reports progress events.

## 6. Storage model

| Store | Contents | Notes |
|---|---|---|
| **OPFS** `/p/{projectId}/src/{sourceId}/original` | Original uploaded bytes | Written once, never modified. SHA-256 stored in IndexedDB. |
| **OPFS** `/p/{projectId}/ds/{datasetId}/v/{versionId}.parquet` | Materialized dataset versions | Immutable. The materialization policy can drop intermediates, which stay recomputable. |
| **OPFS** `/p/{projectId}/ds/{datasetId}/v/{versionId}.sidecar.parquet` | Per-step artifacts (failed-cast values, affected row ids) | Immutable |
| **OPFS** `/tmp/` | In-progress writes | Swept on startup |
| **IndexedDB** (Dexie) | Metadata: projects, sources, importSpecs, datasets, versions, steps, audit, profiles, evidence, analyses, dashboards, conversations, agentRuns, reports, settings, jobs | Transactional, schema-versioned |
| **Cache Storage** | WebLLM weights and model libraries (WebLLM-managed); the DuckDB engine wasm (cache `engine-v1`, written by our service worker after an SRI check) | Visible and deletable in Settings |

**DuckDB and OPFS (measured).**

- Writing Parquet:
  - DuckDB writes Parquet straight into OPFS: `db.registerOPFSFileName('opfs://…')` first, then
    `COPY … TO 'opfs://…'`.
  - The `opfs: {fileHandling: 'auto'}` option alone is **not** enough for `COPY TO`. Without the
    registration the write fails with "No OPFS access handle registered".
  - DuckDB holds a sync access handle on the file until `db.dropFile()` releases it. Only then
    can other code read the file, check its size, or move it.
- Reading originals: CSV originals are read from OPFS through
  `registerFileHandle(…, BROWSER_FSACCESS)`.
- The Parquet reader and writer are a separate DuckDB extension (§10.2).

**Commit protocol.**

1. A worker writes a file to `/tmp/…`.
2. DuckDB releases the file handle.
3. The file moves to its final path with `FileSystemHandle.move()`. This is supported in
   Edge 159 **(measured)**. Where `move()` is unsupported, the file is copied and the original
   deleted.
4. One Dexie transaction inserts the metadata row.

The file becomes visible to the app only through that metadata row. A crash before the commit
leaves only `tmp/` debris, which is swept on startup. *The move-after-DuckDB-write sequence was
not exercised end to end in M0. It is verified in M1.*

**Single writer.** The Web Locks API (`navigator.locks`) with a `datamind-writer` lock elects
one writer tab. Other tabs show "DataMind is open in another tab" and offer "Use here".
**(Measured:)** a second tab could not take the lock while the first held it, and
`locks.query()` reported the holder.

**Persistence (measured on Edge 159 and Chrome 158).**

- `navigator.storage.persist()` returned `false` on a fresh profile. Chromium grants it from
  site-engagement heuristics, such as an installed app or a bookmark, without a prompt.
  - The app therefore never assumes persistence.
  - The app explains eviction risk and offers workspace export after the first import.
- OPFS and IndexedDB data survived a full browser restart.
- `storage.estimate()` reports `quota = usage + 10 GiB` on every profile tested, whatever the
  free disk space. This is Chromium's anti-fingerprinting "static quota" (since Chrome 133).
  - The app treats `estimate()` as a hint and never presents the quota as real capacity.
  - Every write handles `QuotaExceededError` (DATA_INTEGRITY §12).
  - Settings shows the app's own per-project usage accounting.

## 7. Key data flows

### 7.1 Import

```mermaid
sequenceDiagram
  autonumber
  actor U as User
  participant UI
  participant IW as Ingest worker
  participant O as OPFS
  participant D as DuckDB worker
  participant DB as IndexedDB
  U->>UI: Drop file
  UI->>IW: File handle
  IW->>O: Stream copy to tmp, then commit as original (write-once)
  IW->>IW: Streaming SHA-256, magic bytes, limits, ZIP inspection
  IW->>IW: Encoding + dialect detection (text) / sheet & region detection (Excel)
  IW-->>UI: DetectionReport + proposed ImportSpec + raw preview
  U->>UI: Review and correct (header rows, types, locale, ambiguities)
  UI->>D: Run ImportSpec
  D->>D: Stage as all-VARCHAR, then typed projection with TRY_CAST + failure capture
  D->>O: Write v1.parquet (+ _dm_row_id, _dm_src_ref) and sidecar
  D-->>UI: Schema, counts, rejects, warnings
  UI->>DB: One transaction: Source, ImportSpec, Dataset, Version v1, Audit
```

- **CSV path.**
  - A UTF-8 file is registered with DuckDB as a browser file handle and read by `read_csv`. The
    options come from the ImportSpec: `all_varchar`, explicit delimiter and quote, and
    `store_rejects`.
  - Non-UTF-8 files are first transcoded to a UTF-8 temporary file in a streaming pass.
  - **(Measured)** `store_rejects` records ragged rows with their line number and error type
    (`MISSING COLUMNS`, `TOO MANY COLUMNS`).
  - **(Measured)** The single-threaded reader kept source order: `rowid` matched the source line
    order for all 5M rows. `_dm_row_id` is derived from it, and the order is asserted on every
    import.
- **Excel path.**
  - SheetJS runs in the ingest worker. It reads raw cell values, types, number formats, merges,
    hidden rows and columns, and the 1904 flag (all **measured**).
  - Our own code converts date serials to ISO strings, not SheetJS's JS `Date` conversion. This
    avoids timezone shifts and handles the 1900 and 1904 date systems.
  - The selected region becomes an Arrow table of raw text plus typed hints, and then a DuckDB
    staging table.
  - A formula without a cached value arrives as a typed error cell (`t: "e"`) with the formula
    text. It is flagged, never recalculated.
  - Even a 1,000-row preview has to unzip and scan the whole sheet. For a 94 MB XLSX this took
    9.3 s **(measured)**, so previews show progress.

### 7.2 Cleaning step

1. The user picks a suggestion or a step.
2. The engine compiles the step to SQL over the head version.
3. **Preview.** The engine runs the compiled SQL with `LIMIT` and diff statistics: affected rows,
   before/after profile, failures.
4. The user confirms. Consequential steps get an explicit dialog.
5. The engine materializes a new version as Parquet plus a sidecar.
6. One transaction writes the Version row, the Step row, and the Audit entry, and moves the head
   pointer.

See [DATA_INTEGRITY](DATA_INTEGRITY.md) §5–7.

### 7.3 Query and analysis

1. The UI or agent builds a `QuerySpec`.
2. The spec is validated against the version's schema and semantic roles.
3. It is compiled to parameterized, read-only SQL over `read_parquet(version)`.
4. It runs with a timeout and row cap.
5. The Arrow result is converted with safe handling. The connection uses
   `castBigIntToDouble: false` and `castDecimalToDouble: false`. Arrow JS then delivers these
   types **(measured)**:

   | Type | Arrives in JS as | Handling |
   |---|---|---|
   | `BIGINT` | `bigint` | Used as is |
   | `DECIMAL` | Unscaled 128-bit words (`Uint32Array`) | Our formatter applies the column scale |
   | `DATE` | Epoch milliseconds (`number`) | Used as is |
   | `TIMESTAMP` | Epoch milliseconds (`number`), so **microseconds are lost** | Formatted in SQL (`strftime`) or fetched as `epoch_us(...)` BIGINT, never shown from the JS number |
6. An `EvidenceRecord` is created.

### 7.4 Agent question

See [AGENT_DESIGN](AGENT_DESIGN.md) §4. In summary:

1. The controller calls the LLM worker for constrained-JSON *interpret* and *plan* steps.
2. It validates the tool calls.
3. The tools run through the engine facade.
4. It calls the LLM worker for a constrained-JSON *narrate* step.
5. The verifier checks the claims against the evidence.
6. The UI renders evidence cards from the evidence records, not from model text.

## 8. Technology stack (pinned candidates, verified 2026-12-14)

| Area | Choice | Version | License | Notes |
|---|---|---|---|---|
| Build | Vite | 8.4.x | MIT | Static output |
| UI | React, React DOM | 19.3.x | MIT | |
| Language | TypeScript | **7.0.2** (decided in M0 Part B, OD-2) | Apache-2.0 | The native compiler. Nothing in the dependency tree uses its JavaScript API. Build scripts are `.ts` files run directly by Node 24. |
| Styling | Tailwind CSS | 4.3.x | MIT | Class detection is limited to `src/` and `index.html` (`source(none)` plus `@source`), so edits elsewhere in the repository cannot change the CSS or asset names (OD-16). |
| Components | shadcn/ui (CLI copies source into `src/ui/`, Radix base) + lucide-react | CLI 4.24.1 (run with npx, not installed) / 1.92.0 | MIT / ISC | Owned code. Runtime support packages: `radix-ui` 1.8.4 (MIT), `class-variance-authority` 0.7.1 (Apache-2.0), `cn` 0.5.2 (MIT, by shadcn), `tw-animate-css` 1.5.0 (MIT). shadcn's 16 KB Tailwind CSS is vendored into `src/ui/`, so the CLI and its 182 packages are not a dependency. |
| Routing | TanStack Router | 1.171.x | MIT | Typed routes and search params (filter state in the URL) |
| Async state | TanStack Query | 5.108.x | MIT | Caches engine results by spec hash |
| Table | TanStack Table + Virtual | 9.3 / 3.15 | MIT | Headless, with worker-side paging |
| Charts | Apache ECharts (tree-shaken, own ~100-line React wrapper) | 6.1.x | Apache-2.0 | Not `echarts-for-react`, to avoid an extra wrapper |
| Dashboard grid | react-grid-layout | 2.4.x | MIT | |
| SQL engine | @duckdb/duckdb-wasm | **1.32.0 pinned** (DuckDB v1.4.3) | MIT | The npm `latest` tag is a dev build (`1.33.1-dev57.0`). Never install unpinned. The **parquet extension is not built in** **(measured)**: it is self-hosted (§10.2). |
| Engine loader | Own service worker (~60 lines) | — | — | Serves the jsDelivr engine wasm from a same-origin path after an SRI check, then caches it (§10.1) |
| Excel | SheetJS CE (`xlsx`) | **0.20.3 from cdn.sheetjs.com** | Apache-2.0 | The npm registry copy (0.18.5) is outdated and has known CVEs. Do not use it. |
| Encoding hints | chardet | 2.2.x | MIT | Hints only |
| Hashing | hash-wasm | 4.13.x | MIT | Streaming SHA-256 |
| Metadata DB | Dexie | 4.4.x | Apache-2.0 | |
| Schemas | Zod | 4.6.x | MIT | `z.toJSONSchema` feeds the grammar-constrained LLM output |
| Worker RPC | Comlink | 4.4.x | Apache-2.0 | Stable, small |
| Zip (workspace) | fflate | 0.8.x | MIT | |
| Fonts | `@fontsource-variable/inter`, `@fontsource-variable/jetbrains-mono` | latest 5.x at M0 | OFL-1.1 fonts, MIT packaging | Self-hosted through the bundle (no third-party font requests). Latin subsets only. |
| LLM runtime | @mlc-ai/web-llm | 0.2.89 | Apache-2.0 | XGrammar JSON-schema constrained decoding |
| Time series (L) | @bsull/augurs | 0.10.x | MIT/Apache-2.0 | ETS, MSTL, outlier detection (Rust → WASM) |
| Linear algebra (L) | ml-matrix | 6.15.x | MIT | QR for OLS |
| Clustering (L) | ml-kmeans | 7.0.x | MIT | |
| Distributions | selected `@stdlib/stats-base-dists-*` | — | Apache-2.0 | t, F, χ², normal CDFs for p-values |
| Lint/format | Biome | 2.6.x | MIT/Apache-2.0 | Avoids typescript-eslint's dependency on the TS JS API under TS 7 |
| Tests | Vitest (+ browser mode), Playwright, fast-check, @axe-core/playwright | 5.1 / 1.66 / 4.11 / 4.14 | MIT / Apache-2.0 / MIT / MPL-2.0 | |
| Dev-only oracle | Python 3.14 via uv: numpy, scipy, pandas, statsmodels, scikit-learn | per lockfile | BSD-3 | Generates reference JSON. Never shipped. All have Windows cp314 wheels (verified). |

**Implementation choices without a new dependency:** fuzzy category matching uses DuckDB's
built-in `jaro_winkler_similarity` and `damerau_levenshtein` (FR-DQ-006). The decision-tree
classifier (FR-AN-011, M8) is decided in the M8 spike, between `ml-cart` (MIT, mljs) and an
own CART implementation of about 300 lines, both checked against the scikit-learn oracle on
fixed data.

**Rejected or deferred libraries:** echarts-for-react, ExcelJS (no `.xls`, slow maintenance),
xlsx from npm (CVEs), Papa Parse (DuckDB's sniffer covers it; reconsider if M1 shows gaps),
TensorFlow.js (too heavy), ml-random-forest (unmaintained since 2022), Pyodide (deferred,
ADR-011), wllama CPU inference (deferred, ADR-008), LangGraph.js (ADR-010), Next.js (ADR-003).

## 9. Limits and hardware requirements

### 9.1 Browser engine limits

| Factor | Limit | Consequence |
|---|---|---|
| WebAssembly memory | wasm32 ≤ 4 GB per instance, often lower in practice | DuckDB working set is bounded. Query from Parquet with pushdown rather than loading whole tables. **(Measured)** A 5M-row CSV import peaked at 2.6 GB in one process. |
| DuckDB-WASM threading | Single-threaded (EH bundle) without cross-origin isolation | Roughly several times slower than native DuckDB. Cross-origin isolation is deferred (ADR-012). |
| SheetJS | Builds the whole workbook in JS memory (dense mode reduces this) | **(Measured)** 7.2M cells took 42.8 s and peaked at 1.28 GB in one process. The limits are in §9.2. Beyond them, the app suggests exporting the sheet to CSV. |
| Tab lifetime | Work stops when the tab closes. No background processing. | Long jobs are restartable, and interrupted jobs are detected. |

### 9.2 Dataset size tiers and hard limits (one set of numbers)

The tiers and the hard limits are the same numbers. The upper edge of the **Large** tier *is*
the hard limit, and nothing above it is accepted. The numbers come from the M0 measurements
(FEASIBILITY §4–5), taken on a 32 GB laptop with Edge 159 and a 12-column retail fixture.

| Tier | CSV / TSV | XLSX / XLS | Measured experience at the tier's upper edge |
|---|---|---|---|
| **Comfortable** | ≤ 1M rows **and** ≤ 100 MB | ≤ 1M cells **and** ≤ 10 MB | The import is interactive. **CSV, 1M rows / 75 MB:** import 7.0 s plus checksum 6.7 s, queries 11–94 ms (p50). **XLSX, 600k cells / 7.8 MB:** parse 3.3 s. |
| **Large** (accepted with a warning and progress UI) | ≤ 5M rows **and** ≤ 400 MB **and** ≤ 60M cells | ≤ 8M cells **and** ≤ 100 MB | Usable, with slower operations. **CSV, 5M rows / 379 MB:** import 36.4 s plus checksum 33.5 s, queries 55–508 ms (p50), peak 2.6 GB in one process. **XLSX, 7.2M cells / 94 MB:** parse 42.8 s, peak 1.28 GB in one process. |
| **Over limit** | Above any Large bound | Above any Large bound | Rejected with guidance: split or filter the file, or, for Excel, save the sheet as CSV. |

The limits are enforced at three points:

| When | Checks |
|---|---|
| Before parsing | File size. For CSV, a cell estimate from the header plus a sample of the mean line length. For XLSX, the sheet's `<dimension>` element, read from the ZIP without parsing the sheet *(cheap dimension read to be built and verified in M1)*. |
| During staging | Actual rows and cells. Staging aborts cleanly once a limit is crossed. |
| During the DuckDB session | `memory_limit` is set so that an out-of-memory condition becomes a clean error, not a crashed tab. |

Other fixed limits:

- ZIP expansion ratio ≤ 200:1, and total uncompressed size ≤ 1 GB (zip-bomb guard).
- All limits live in one `limits.ts` module, which the import UI, the engine checks and the
  docs reference.

**Unverified assumptions** (tracked in DECISIONS §8):

- **Wide text columns.** Memory grows with string width. The 400 MB / 60M-cell bound was
  measured on a fixture of short strings. M1 adds a text-heavy fixture, and the bound is lowered
  if needed.
- **Smaller machines.** Devices with less RAM may fail inside the Large tier. On Chromium, the
  app reads `navigator.deviceMemory`, which is capped at 8. On devices reporting less than 8 GB
  it warns before Large-tier imports. M8 adds a measurement on an 8 GB device.

### 9.3 Storage quota and persistence

| Browser | Quota | Eviction behaviour | Source |
|---|---|---|---|
| Chrome / Edge | Real quota up to ~60% of total disk per origin. `estimate()` reports `usage + 10 GiB`. | Best-effort unless `persist()` is granted (heuristic and silent; denied on a fresh profile). Evicted under storage pressure. | **Measured** (Edge 159, Chrome 158) + vendor docs |
| Firefox | Best-effort up to ~10% of disk (≤ 10 GiB group); persistent up to 50% | Prompts the user for `persist()` | Vendor docs (not tested) |
| Safari | ~60% of disk for the browser app | **Script-writable storage can be deleted after 7 days of Safari use without user interaction with the site.** Export is essential. | Vendor docs (not tested; Safari is best-effort, NFR-COMP-001) |

**Origin binding.** All local data belongs to the exact origin
`https://datamind-analytics.pages.dev`.

- Renaming the Pages project or adding a custom domain later creates a new, empty origin.
  Users' data stays behind at the old one.
- The slug is therefore fixed before the first public deployment.
- Any later origin change requires an in-app "export workspace" notice on the old origin first
  (risk R17).
- Preview deployments (`<hash>.datamind-analytics.pages.dev`) are separate origins with
  separate, throwaway storage.

Persistence is **per browser profile on one device**. Clearing site data or using a private
window loses data. The UI says this plainly and never implies sync.

### 9.4 AI hardware and download requirements

Download sizes and VRAM come from WebLLM 0.2.89's prebuilt records and the Hugging Face file
listings (2026-12-14). Speed, stability and accuracy were **measured** on the development laptop
only (FEASIBILITY §6). Tiers follow DECISIONS ADR-018.

| Tier | Candidate model (q4f16) | Download | GPU / shared memory | Fallback (no `shader-f16`) | Measured on the UHD 620 |
|---|---|---|---|---|---|
| Standard | Qwen3-1.7B or Qwen3.5-2B | ≈ 0.98 GB / ≈ 1.08 GB | 2,037 MB / 2,245 MB | q4f32 ≈ 2.6 GB | 1.7B decode 4.1 tokens/s. Accuracy not measured (GPU reset first). |
| Quality | Qwen3.5-4B (alternatives: Qwen3-4B, Phi-4-mini) | ≈ 2.39 GB | ≈ 3.9 GB | q4f32 ≈ 4.7 GB | Not measured |
| *Dropped* | Qwen3.5-0.8B | ≈ 0.45 GB | 1,629 MB | — | 40–60 s per Interpret call; scope 0/10, intent 4/8, column mapping 1/7 |

- **Requirements.** A WebGPU-capable browser (NFR-COMP-002). On integrated GPUs, "GPU memory" is
  shared system RAM, so 16 GB system RAM is recommended. Peak browser memory during inference was
  2.9–3.4 GB across all processes.
- **Context.** All prebuilt configurations default to a **4,096-token context window**. The agent
  is designed for this (AGENT_DESIGN §6). Larger windows cost more GPU memory.
- **Capability probe.** Before any download, the app checks:
  - whether `navigator.gpu` exists and an adapter can be requested
  - adapter info
  - the `shader-f16` feature
  - `maxBufferSize` and `maxStorageBufferBindingSize`

  The probe cannot predict speed or stability: the UHD 620 passes every check and still showed
  GPU resets. After the model loads, a short micro-benchmark measures prefill and decode speed and
  sets the stage timeouts (AGENT_DESIGN §3).
- **Download consent.** The download dialog states the size, the host (Hugging Face, which sees
  the IP and user-agent but no data), where the files are cached, how to delete them, and the
  speed measured on the reference device.
- **Speed (measured).** On the Intel UHD 620, decode runs at 4–6 tokens/s and prefill at 10–26
  tokens/s for the 0.8B and 1.7B models. One Interpret call took 40–60 s with the smallest model.
  Faster GPUs are expected to do better, but none has been measured (DECISIONS U11).
- **Stability (measured).** WebLLM inference caused Windows GPU driver resets (TDR) on this
  device, and the page could not recover the GPU without a reload (FEASIBILITY §6.7, R23).
- **Default experience.** Guided Ask is the default entry on every device. Free-text Ask is
  opt-in and labelled "Experimental" until a tier passes the M7 gate (ADR-018).

## 10. Security architecture

### 10.1 Static headers (`public/_headers`, ≤ 100 rules, ≤ 2,000 chars per line)

```
/*
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/ https://huggingface.co/mlc-ai/ https://*.hf.co https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()
  Cross-Origin-Opener-Policy: same-origin
/sw.js
  Cache-Control: no-cache
```

No rule sets long-lived caching. Pages applies `_headers` to the SPA fallback as well, so a
one-year rule on `/assets/*` would also cache `index.html` under the name of a missing asset.
Hashed assets therefore use the Pages default (`max-age=0, must-revalidate`, revalidated by
ETag). See DECISIONS OD-14 and FEASIBILITY §9.

A local server sent this policy, with identical directives, in the M0 spikes. Every directive
choice below is backed by a measurement (FEASIBILITY §3).

| Directive / source | Why it is there | Evidence |
|---|---|---|
| `script-src 'self' 'wasm-unsafe-eval'` | WebAssembly compilation (DuckDB, the WebLLM kernels, XGrammar, the tokenizer) needs `'wasm-unsafe-eval'`. **`'unsafe-eval'` is not included.** | Zero `script-src` violations under enforcement, across all of these: DuckDB loading, queries and Parquet, and WebLLM model loading and inference with grammar-constrained JSON. |
| `worker-src 'self'` (no `blob:`) | Every worker script is a self-hosted file: the DuckDB worker, the ingest worker and the LLM worker. No blob-URL workers are created. | Workers started under `worker-src 'self'` with no violations |
| `connect-src` without `blob:` | Loading the DuckDB wasm through a blob URL needs `fetch(blob:)`. CSP governs that fetch through **`connect-src`, not `worker-src`**, and it failed under the strict policy. The service worker removes the need for it. | blob mode under the strict policy hung, with a `connect-src` report for `blob:` |
| `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/` | The engine wasm is 34,242,586 bytes, which exceeds Pages' 25 MiB file limit. Our service worker answers a same-origin request for `/engine/1.32.0/duckdb-eh.wasm`. It fetches the file from this exact versioned path with `integrity: sha256-TCIb+lnB…`, and caches it. | SW mode worked under the strict policy. The DuckDB worker's request was intercepted (`clientTypes: ["worker"]`). Warm loads never touched jsDelivr. |
| `https://huggingface.co/mlc-ai/` + `https://*.hf.co` | Model weights. Hugging Face redirects every file, either to `huggingface.co/api/resolve-cache/…` or to a **regional CDN host**: `us.aws.cdn.hf.co` from this location. **This is a deliberate, narrow wildcard.** The CDN hostnames vary by region and have changed over time, so an exact list would break downloads for some users. `*.hf.co` is Hugging Face's own infrastructure domain; user content (Spaces) is on `hf.space`. CSP ignores the path after a redirect, so the `/mlc-ai/` path scopes only the first request. | Report-only discovery run, then an enforced cold download that passed with these two sources |
| `https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/` | WebLLM model libraries (wasm kernels). They come from a **mutable `main` branch**, so they are self-hosted in M7 and this source is then removed. | Observed in the discovery run |
| *(absent)* DuckDB extension host | Parquet is a DuckDB extension that autoloads from `extensions.duckdb.org`. The strict policy blocked it, and DuckDB surfaced the block as a misleading `RuntimeError: function signature mismatch`. The signed, unmodified extension (3.0 MB) is now **served from our own origin** (`SET custom_extension_repository`). | Self-hosted extension loaded in 239–389 ms with zero external requests |
| *(absent)* `localhost` / Ollama | The optional Ollama provider ships in M11. Only then are `http://127.0.0.1:11434` and `http://localhost:11434` added, after checking Chrome's Local Network Access prompt. | — |
| `style-src 'unsafe-inline'` | Radix's scroll lock (`react-remove-scroll`, used by every modal Radix component) inserts a `<style>` element whose content depends on the scrollbar width, so no fixed hash can allow it. A static nonce would be public on a static site. React `style` props and ECharts use CSSOM and are not affected. **Kept (OD-11).** | Measured in M0 Part B: without it the shell had zero violations, and opening a Radix dropdown raised two `style-src-elem` violations per open |
| No `report-uri` / `report-to` | No backend exists to receive reports, and a third-party collector would leak usage. Violations are logged to the console and asserted in E2E tests. | — |

**Cross-Origin-Opener-Policy.** `same-origin` puts the app in its own browsing-context group.
Cross-origin windows it opens, or that open it, get no `window.opener` handle. This protects
against opener-based attacks. It does **not** make the page cross-origin isolated, which would
also need COEP; that is deferred (ADR-012).

**What the CSP guarantees, and what it does not.** This is the basis for every privacy
statement in the product and docs.

- **It does.** It blocks `fetch`, XHR, WebSocket, `EventSource` and `sendBeacon` from the page,
  its workers and its service worker to any host outside the list above. A bug that tried to
  send data to an arbitrary server would be refused by the browser.
- **It does not:**
  - stop top-level navigation, `window.open`, or a link the user clicks from carrying data in a
    URL (CSP has no enforced navigation directive)
  - stop data being encoded into a GET request to an *allowed* host, if attacker-controlled
    script ran in the page. The allowed hosts are static CDNs, which only lowers the risk.
  - stop browser extensions, which run with their own permissions
  - protect against a compromised build or a compromised Pages account, which could change the
    policy itself

  Defences against these: no rendering of links or HTML from data or model output, supply-chain
  controls (§10.2), and the E2E privacy test.
- **Product wording.** Product copy therefore says *"Your files are processed on this device.
  DataMind does not upload them."* It never says data "cannot" leave the device.

### 10.2 Threat model summary

| Threat | Mitigation |
|---|---|
| Malicious spreadsheet content (prompt injection in cells or headers) | Content enters the LLM only as bounded, escaped, delimited data in tool-result digests. Model outputs are constrained to JSON schemas whose actions are read-only tools. Rendering never interprets model text as HTML, links or images. See AGENT_DESIGN §9. |
| XSS via cell values | React text rendering only. No `dangerouslySetInnerHTML` with data. Markdown rendering is restricted (no raw HTML, links or images). Strict CSP. |
| Zip bombs / huge files / parser DoS | ZIP central-directory pre-check (total uncompressed size, ratio), size limits, cell limits, parse in a worker with a timeout and terminate |
| Formula injection in exports | Prefix-escape cells starting with `= + - @ \t \r` |
| Malicious workspace import | Zod-validated manifest, hash checks, size limits. No executable content. Spec migrations are pure functions. |
| Supply chain (bundle compromise hits every user's local data) | Lockfile, exact pins, `npm ci`, Dependabot alerts, `npm audit` in CI. The engine wasm is fetched with an SRI `integrity` value by the service worker, so a changed file is refused. The self-hosted parquet extension is checked against a pinned SHA-256 at build time and loaded with `allowUnsignedExtensions: false`, so DuckDB's signature check stays on. The SheetJS tarball is pinned with integrity. The WebLLM model libraries are self-hosted from M7. Model weights are content-addressed by WebLLM's tensor-cache manifest (to be confirmed in M7). |
| Local Ollama endpoint abuse (M11 only) | Not in the v0.1 CSP. When added: the exact loopback port, explicit opt-in, only schema and digests sent, and Chrome's Local Network Access prompt applies. |
| Clickjacking | `frame-ancestors 'none'` |
| Multi-tab corruption | Web Locks single-writer |

### 10.3 Read-only SQL (FR-EXP-005, later)

The SQL console is user-facing only. **The LLM never writes SQL.** The guards are:

- one statement, parsed with DuckDB's own parser and checked to be a `SELECT` or `WITH … SELECT`
- execution against a connection whose only objects are views over Parquet files
- `enable_external_access=false` and `lock_configuration=true` where DuckDB-WASM supports them
  (verified in M4)
- wrapped `LIMIT`, and a timeout via `cancelSent`/interrupt

## 11. Deployment

| Item | Decision |
|---|---|
| Host | Cloudflare Pages (Free): unlimited static requests and bandwidth (none stated as capped), **25 MiB per file**, 20,000 files, 500 builds per month, 1 concurrent build, 20-minute build timeout, `_headers` ≤ 100 rules |
| URL | **`https://datamind-analytics.pages.dev`**. The product name stays "DataMind"; `datamind-analytics` is only the Pages project slug (OD-5, decided). On 2026-12-14 that hostname had no DNS record, so the slug appeared unclaimed (`datamind.pages.dev` answers, so that slug is taken). **Availability confirmed on 2026-12-15**, when the user created the Pages project with this slug. The origin is permanent (§9.3). |
| Pipeline | GitHub repository → Cloudflare Pages Git integration (production = `main`, preview deployments per PR). GitHub Actions runs CI. Branch protection on `main` requires green CI. |
| Build | Pages settings: build command `npm ci && npm run build`, output `dist`, env vars `NODE_VERSION=24.19.0` and `SKIP_DEPENDENCY_INSTALL=1`. Pages otherwise installs dependencies itself with an unstated command; skipping that makes `npm ci` the only, lockfile-exact install. Pages' own default is Node 22. `.nvmrc` (24) drives CI. `npm run build` vendors and hash-checks the parquet extension, runs Vite, then fails if any `dist/` file reaches 24 MiB. |
| SPA routing | Pages serves `index.html` for unknown paths when no top-level `404.html` exists. `public/assets/404.html` gives a missing file under `/assets/` a real 404 with `no-store` (OD-15), because Pages serves the nearest `404.html` first. `scripts/serve-dist.ts` follows the same rules for local and CI tests. |
| 25 MiB rule | The DuckDB `duckdb-eh.wasm` (34,242,586 bytes = 32.7 MiB) **cannot** be hosted on Pages. The service worker loads it from jsDelivr at a pinned version with an SRI check (§10.1). jsDelivr serves it brotli-compressed, a 5.2 MB transfer **(measured)**. A CI check fails the build if any `dist/` file exceeds 24 MiB. |
| Self-hosted binaries | The DuckDB worker JS (773 KB), bundled by Vite from the exact-pinned npm package (lockfile integrity), and the parquet extension `duckdb-ext/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm` (3,045,039 bytes, SHA-256 `22765c8f…4f55`), which `scripts/vendor-duckdb-ext.ts` downloads before every build and refuses on any hash mismatch. |
| Model weights | Hugging Face (`mlc-ai/*`), redirected to Hugging Face's CDN. Never hosted on Pages: the shards are ~32 MB each, above the file limit. |
| Model libraries | WebLLM defaults to `raw.githubusercontent.com` on a mutable branch. **Self-hosted on Pages in M7**, pinned by hash, and the CSP source is then removed. |
| JS bundle | The WebLLM library is ~6 MB raw / 2.1 MB gzip **(measured)**. It is lazy-loaded only in the LLM worker after the user opts in, and never imported by the main bundle. |

## 12. Repository layout (planned; created in M0 Part B)

```
/
├─ CLAUDE.md, README.md, LICENSE, .gitignore, .gitattributes, .nvmrc, package.json, biome.json,
│  components.json, tsconfig.json, vite.config.ts, vitest.config.ts, playwright.config.ts
├─ .github/workflows/ci.yml   # Biome, typecheck, unit tests, build, audit, Playwright smoke test
├─ docs/                      # this blueprint
├─ public/_headers            # security headers (CSP from §10.1)
├─ public/sw.js               # engine-loading service worker (SRI, engine-v1 cache)
├─ public/duckdb-ext/         # vendored parquet extension (written by the build script, hash-checked, git-ignored)
├─ public/theme-init.js       # applies the saved theme before first paint (no inline scripts under the CSP)
├─ src/
│  ├─ app/                    # shell, providers, layout, error boundaries
│  ├─ routes/                 # TanStack Router route tree
│  ├─ features/               # overview, library, import, cleaning, explorer, dashboards, advisor, reports, settings
│  ├─ ui/                     # shadcn components and their vendored CSS; later the chart wrapper and data table
│  ├─ routeTree.gen.ts        # generated by the TanStack Router plugin, committed so typecheck runs before a build
│  ├─ engine/                 # framework-free deterministic core
│  │  ├─ ingest/  storage/  duckdb/  query/  profile/  transform/  analytics/  evidence/  dashboards/  workspace/
│  ├─ agent/                  # providers/, controller/, tools/, prompts/, guardrails/, evals/
│  ├─ workers/                # ingest.worker.ts, analytics.worker.ts, llm.worker.ts
│  └─ lib/                    # ids, numbers, dates, formatting, result adapters
├─ tests/
│  ├─ fixtures/               # generator + small committed fixtures
│  ├─ oracle/                 # Python reference generator (uv) + committed expected JSON
│  ├─ unit/  browser/  e2e/  evals/
├─ scripts/                   # vendor-duckdb-ext.ts, check-dist-size.ts, serve-dist.ts (applies _headers),
│                              # lib/pages-headers.ts; later fixture generation and benchmarks
└─ spikes/m0-feasibility/     # M0 experiment harness and result JSON (evidence, not app code)
```

## 13. Development environment findings (inspected 2026-12-14)

| Item | Finding | Impact |
|---|---|---|
| Machine | HP EliteBook x360 1040 G6, Windows 11 Pro (build 26300) | — |
| CPU | Intel i7-8665U, 4 cores / 8 threads, 15 W | Builds and tests are moderately slow. Keep the dev server light (another reason for Vite). |
| RAM | 32 GB DDR4-2667, dual channel (≈ 16.7 GB free at inspection) | Enough for the Standard tier on shared memory |
| GPU | Intel UHD Graphics 620 (integrated, Gen 9.5), no CUDA | **(Measured)** WebGPU works in Edge 159 and Chrome 158, headed and headless. The adapter is the real Intel GPU (`gen-9`), not a software fallback. `shader-f16` is supported, so q4f16 models are used. `maxBufferSize` and `maxStorageBufferBindingSize` are ~2 GB. |
| Browsers | Edge 159.0.4402.55 (Chromium 159), Chrome 158.0.8127.108 | Playwright drives the installed browsers (`channel: msedge/chrome`), so no browser download is needed |
| Disk | C: 10.7 GB free of 230 GB (after cleanup); D: 58.7 GB free | Spike browser profiles, fixtures, the npm cache and Playwright artifacts are kept on D:. The user's normal browser profile (OPFS and model cache) stays on C:, so watch free space when testing the Quality tier (2.4 GB of weights). |
| Runtimes | Node 24.19.0, npm 11.17.0, git 2.55, uv 0.13.10, Python 3.14.5 and 3.13.1, Java 26, WSL2 | Node and npm are enough for the app. uv and Python are for the oracle only. |
| Missing | gh CLI, pnpm, Docker, Ollama | None required. gh is optional for repository setup. Ollama is optional later. |
