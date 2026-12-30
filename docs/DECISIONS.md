# DataMind — Decision Log

| | |
|---|---|
| Status | Living document. Append new entries and never rewrite history: mark entries Superseded instead. |
| Date | 2026-12-15 (last entry) |
| Format | ADR-lite: context → decision → consequences → status |

**Status values:** *Accepted* (in force) · *Proposed* (recommended, awaiting evidence or approval)
· *Superseded* (replaced; kept for history).

---

## 1. Architecture decisions

### ADR-001 — Browser-only static application (no backend)
- **Context.** Two non-negotiable requirements: public hosting on a free `*.pages.dev`
  subdomain, and no paid AI or hosting. Datasets must stay in the browser.
- **Decision.** All ingestion, storage, analytics and AI inference run in the user's browser. No
  application server or serverless functions.
- **Alternatives considered:**
  - FastAPI on a free PaaS: sleeps, small RAM, often needs a card, and holds user data.
  - Cloudflare Pages Functions or Workers: free quota exists, but there is no compelling use.
    Compute-heavy analytics do not fit Workers' CPU limits, and it would break the privacy
    guarantee.
  - Hybrid with a server for large files: violates both constraints.
- **Consequences:**
  - Gains: zero cost, strong privacy, no server security surface.
  - Costs: dataset size ceiling, device-dependent speed and AI availability, per-browser
    persistence, no sharing or sync (ARCHITECTURE §3, §9).
- **Revisit if** sharing, sync or very large datasets become goals.
- **Status:** Accepted.

### ADR-002 — Cloudflare Pages with Git integration
- **Context.** Free, Git-based, static hosting is required.
- **Decision.** Cloudflare Pages Free with GitHub integration. `main` deploys to production, PRs
  get preview URLs. GitHub Actions runs CI, and branch protection gates `main`.
- **Verified limits** (Cloudflare docs, page modified 2026-11-28):
  - 25 MiB maximum per asset
  - 20,000 files per site (Free)
  - 500 builds per month, 1 concurrent build, 20-minute build timeout
  - `_headers` ≤ 100 rules, ≤ 2,000 characters per line
  - no static bandwidth or request cap stated
  - 100 projects per account
- **Consequences.** The 25 MiB rule forces ADR-005. The CSP must fit in one 2,000-character line.
- **Status:** Accepted.

### ADR-003 — Vite + React SPA instead of Next.js
- **Context.** Next.js was in the first proposal. With no server, its main features (server
  rendering, server components, route handlers) do not apply. Static export restricts dynamic
  routes. The Next.js dev server is also heavier on a 4-core laptop.
- **Decision.** Vite 8 + React 19 + TanStack Router (typed routes and search params).
- **Status:** Accepted.

### ADR-004 — DuckDB-WASM as the single compute engine
- **Context.** The first proposal used Polars and DuckDB, which have overlapping and slightly
  different null, type and date semantics. Polars has no maintained browser build.
- **Decision.** All ingestion typing, profiling, transforms and queries are DuckDB SQL compiled
  from typed specs. JS/WASM is used only for statistics that SQL cannot express.
- **Consequences.** One semantic model. SQL compilers need careful tests. DuckDB-WASM is
  single-threaded by default (ADR-012).
- **Status:** Accepted.

### ADR-005 — Load DuckDB-WASM from jsDelivr, pinned and hash-verified
- **Context.** The DuckDB-WASM 1.32.0 binaries are 32.4 MiB (coi), 32.7 MiB (eh) and 37.5 MiB
  (mvp), all over Pages' 25 MiB limit. The npm `latest` tag points to a **dev** build
  (`1.33.1-dev57.0`). The last stable release is 1.32.0 (2025-12-16).
- **Decision.**
  - Pin `@duckdb/duckdb-wasm@1.32.0`.
  - Self-host the small JS and worker files.
  - Fetch the `.wasm` from `cdn.jsdelivr.net` at the exact version, verify its SHA-256 against a
    constant in the source, then instantiate from the verified bytes.
  - CI fails if any `dist/` file is ≥ 24 MiB.
- **Consequences:**
  - New third-party runtime dependency (jsDelivr). If it is down, analytics cannot start on a
    first visit. Mitigation: later service-worker caching (M12), plus an alternative mirror
    (unpkg) with the same hash.
  - Stable is a year old. A dev build is adopted only if a needed fix exists and the full test
    suite passes (OD-3).
- **Status:** *Superseded in part by ADR-019* (2026-12-15). The pinned jsDelivr source and the
  24 MiB CI check still stand. The "verify SHA-256, then instantiate from the verified bytes"
  mechanism is replaced, because instantiating from bytes needs a `blob:` URL, which the strict
  CSP blocks (measured).
  - *Correction (review finding H3):* this entry previously read "Accepted (verified in spike
    S1)" before S1 had run. The status was wrong when written.

### ADR-006 — IndexedDB (Dexie) for metadata, OPFS for files
- **Decision.**
  - OPFS holds write-once originals, immutable Parquet versions, sidecars and tmp.
  - Dexie holds metadata with transactional commits.
  - Web Locks provide single-writer tabs.
- **Alternative considered.** One persistent DuckDB database file in OPFS for everything.
  Rejected for metadata: IndexedDB has mature transactions, migrations and browser support, and
  keeping metadata out of the engine makes engine restarts safe.
- **Status:** Accepted.

### ADR-007 — SheetJS Community Edition 0.20.3 from cdn.sheetjs.com
- **Context.** We need XLSX, XLSM, XLS (and XLSB and ODS) in the browser, with merged cells,
  number formats and cached formula values.
  - ExcelJS lacks `.xls` and its maintenance has slowed.
  - The `xlsx` package on npm is frozen at 0.18.5, which has known prototype-pollution and ReDoS
    advisories.
- **Decision.**
  - Install SheetJS CE 0.20.3 (Apache-2.0) from the vendor tarball URL, pinned with an integrity
    hash.
  - Run it only in the ingest worker.
  - Disable VBA extraction.
  - Convert date serials with our own code.
- **Status:** Accepted.

### ADR-008 — WebLLM as the primary AI runtime, with our own controller
- **Context.** No paid inference is allowed, so the model runs on the visitor's GPU. WebLLM
  0.2.89 supports grammar-constrained JSON (`response_format: {type:'json_object', schema}` via
  XGrammar). Native function calling is limited to 5 Hermes 8B models. The prebuilt
  configuration of every **candidate** model has a 4,096-token context window (some other prebuilt
  models use 1k or 2k; review finding M12).
- **Decision.**
  - WebLLM runs in a dedicated worker.
  - All tool use goes through our own typed registry, using schema-constrained JSON with dynamic
    enums. Model-native function calling is never used.
  - Model choice is tiered (ADR-018, which supersedes ADR-017).
- **Alternatives considered:**
  - wllama (llama.cpp → WASM, CPU only, MIT): would give a CPU fallback, but sub-1B models are too
    weak and larger ones too slow on CPU, and it needs cross-origin isolation for threads.
    Deferred.
  - Transformers.js: possible, but WebLLM has more mature constrained decoding for chat models.
- **Status:** Accepted.

### ADR-009 — Ollama as an optional, later local runtime
- **Context.** Ollama cannot be hosted for free and is not available to visitors. On a user's own
  machine it can run larger models.
- **Decision.**
  - Provider implemented in M11.
  - Loopback only by default.
  - Requires `OLLAMA_ORIGINS` to include the app origin and acceptance of Chrome's Local Network
    Access prompt (Chrome 142+).
  - Receives schema and digests only.
- **Status:** Accepted.

### ADR-010 — No LangGraph; a small typed state machine in TypeScript
- **Context.** The agent is a bounded pipeline with 2–4 constrained LLM calls. LangGraph's value
  (checkpointing, graph orchestration, multi-agent support) does not offset its dependency weight
  and abstraction cost here. The Python version cannot run in the browser anyway.
- **Decision.** Our own controller (AGENT_DESIGN §4): explicit states, budgets and typed
  transitions, fully unit-testable with a Fake provider.
- **Status:** Accepted.

### ADR-011 — Advanced analytics in JS/WASM, with Python as a dev-only oracle
- **Context.** scikit-learn and statsmodels are unavailable in the browser without Pyodide.
  Pyodide would add roughly tens of MB of runtime, 5–20 s cold start, and a second language at
  runtime.
- **Decision (proposed).**
  - `@bsull/augurs` for time series (ETS, MSTL, outliers).
  - `ml-matrix` for our own OLS and logistic regression implementations.
  - `ml-kmeans` for clustering.
  - `@stdlib` distributions for p-values.
  - All validated against committed Python oracle outputs.
  - A spike at the start of M8 compares this against lazy-loaded Pyodide on accuracy, bundle
    size, cold start and memory.
- **Status:** Proposed (decision at M8, OD-6).

### ADR-012 — No cross-origin isolation in v1
- **Context.** Threaded DuckDB (`coi` bundle) and threaded WASM need COOP and COEP
  (`require-corp` or `credentialless`). COEP can break cross-origin model downloads and
  complicates the CDN setup.
- **Decision.** Use the single-threaded `eh` bundle. Revisit with M0 and M4 benchmark data.
- **Note on the headers (review finding L8).** `_headers` sends
  `Cross-Origin-Opener-Policy: same-origin` but no COEP. This does **not** contradict this ADR:
  - COOP alone only separates the app's browsing-context group from cross-origin windows
    (`window.opener` protection).
  - Cross-origin isolation needs COOP **and** COEP, and COEP is deliberately absent.
  - M0 confirmed `crossOriginIsolated === false` on the spike pages.
- **M0 data.** Single-threaded DuckDB ran 1M-row aggregations in 11–94 ms and 5M-row ones in
  55–508 ms (p50, from Parquet). Threads are not needed for v0.1.
- **Status:** Proposed (OD-7). The M0 numbers support keeping it.

### ADR-013 — No telemetry
- **Decision.**
  - No analytics, error-reporting services, cookies or third-party fonts.
  - Diagnostics are user-initiated: "Copy diagnostic report" in Settings copies versions,
    capabilities and the last error, and never includes data.
- **Status:** Accepted.

### ADR-014 — Biome for lint and format, `tsc` for type checking
- **Context.** TypeScript 7.0 (the native compiler) is current. typescript-eslint relies on the
  TypeScript JS API, and its compatibility with TS 7 is unverified.
- **Decision.** Biome 2 for lint and format, and the TypeScript compiler for `--noEmit` type
  checks. TS 7 vs 6 is decided in M0 by trying the toolchain (OD-2).
- **Status:** Proposed.

### ADR-015 — Deterministic playbooks over LLM planning
- **Context.** Small models plan unreliably.
- **Decision.**
  - The model interprets the question into a typed intent.
  - Deterministic playbooks produce the tool calls.
  - LLM planning is used only for intent `other`, and is bounded.
  - Guided Ask reuses the same pipeline without a model.
- **Status:** Accepted.

### ADR-016 — Import by staging as text, then an explicit typed projection
- **Decision.**
  - Never let a parser's type inference coerce data unnoticed.
  - Stage as VARCHAR, cast per ImportSpec with `TRY_CAST`, and capture failures with their
    original text in sidecars.
- **Status:** Accepted.

### ADR-017 — Model tiers (provisional) — superseded by ADR-018
- **Decision (proposed).**
  - Lite: Qwen3.5-0.8B (≈ 0.45 GB download, ≈ 1.6 GB VRAM).
  - Standard: Qwen3.5-2B (≈ 1.08 GB, ≈ 2.2 GB).
  - Quality: Qwen3.5-4B (≈ 2.39 GB, ≈ 3.9 GB).
  - Alternates: Qwen3-1.7B and Qwen3-4B (WebLLM flags these as suitable for low-resource devices,
    unlike Qwen3.5 2B/4B), and Phi-4-mini (MIT).
  - Qwen3.5 is Apache-2.0 (Hugging Face license tag).
- **Status:** Superseded by ADR-018 (2026-12-15). M0 measured the Lite candidate and could not
  measure the others on the development laptop.

### ADR-018 — AI tiers and the default Ask experience, from M0 measurements
- **Context.** FEASIBILITY §6, on the development laptop (Intel UHD 620, Edge 159):
  - WebLLM loads and runs under the final CSP. Grammar-constrained JSON works, provided grammar
    schemas carry no length/count keywords and one leading think block is stripped.
  - Speed: 40–60 s per Interpret call and about 2 minutes per free-text question with the
    smallest model (Qwen3.5-0.8B). Qwen3-1.7B is slower per token.
  - Stability: 6 GPU driver resets (Windows TDR) in 6 runs, after a first clean run of 27 calls.
    Once the device is lost, the page cannot recover it (in-page reload failed 3 of 3).
  - Accuracy, Qwen3.5-0.8B on 10 questions: scope 0/10, intent 4/8, column mapping 1/7.
  - Qwen3-1.7B and Qwen3.5-2B: accuracy **not measured** (device lost first). No faster or more
    stable device has been measured (U11).
- **Decision.**
  1. **Guided Ask is the default Ask entry on every device in v0.1.** Free-text Ask is an opt-in
     mode labelled "Experimental". It becomes the default for a tier only when that tier passes
     the M7 gate (intent ≥ 85%, column mapping ≥ 80%) on a measured device class. The UI names
     the device class the measurement came from.
  2. **Qwen3.5-0.8B is dropped.** There is no Lite tier for free-text interpretation.
  3. **Candidates for the M6 eval:** Qwen3-1.7B and Qwen3.5-2B (Standard), and Qwen3.5-4B or
     Qwen3-4B (Quality). No tier is offered in the UI until it has an eval baseline.
  4. **The deterministic narrator is the default narrator.** Model narration is offered only on
     a tier whose eval shows an acceptable verified-claim rate.
  5. **The model never loads automatically.** Loading follows an explicit action and a consent
     dialog that states the download size and the speed measured on the reference device.
  6. **Device loss** turns the model off until the page is reloaded, with Guided Ask in its place
     (AGENT_DESIGN §14).
- **Consequences.**
  - v0.1 is complete without the model meeting any bar (ADR-025). Every v0.1 exit criterion that
    involves AI is about honesty and fallback, not model quality.
  - The product pitch must not lead with free-text questions in plain English.
  - The development laptop cannot run AI evals reliably (R2, R23). M6 needs a second device with
    a stronger GPU. Without one, M6 records the 1.7B/2B baselines with short, spaced eval runs on
    this laptop and reports the resets.
- **Alternatives considered.**
  - Keep free-text Ask as the default: rejected by the measurements above.
  - Defer WebLLM until after v0.1, shipping the deterministic advisor and Guided Ask first. This
    would save most of M6's AI work. Not chosen (OD-12, 2026-12-15).
  - A hosted model: violates the no-cost and no-backend constraints.
  - Ollama (M11) for users with capable hardware: still planned for later.
- **Status:** Accepted, 2026-12-15 (OD-12). The user kept WebLLM in v0.1 as an optional
  Experimental feature, with all six points above as required safeguards. Every deterministic
  feature, Guided Ask included, works without WebGPU or a model (NFR-AI-001).

### ADR-019 — Load the DuckDB engine through our own service worker with SRI (no `blob:`)
- **Context.**
  - The engine wasm (34,242,586 bytes) exceeds Pages' 25 MiB limit, so it must come from a CDN.
  - The review asked for hash verification without loosening the CSP, and asked us to
    investigate `worker-src` rather than add `blob:` to `connect-src`.
  - M0 measured three loading modes under an enforced strict policy:

    | Mode | Result |
    |---|---|
    | Direct CDN URL | Works, but **no integrity check** |
    | Fetch, verify, then a `blob:` URL | **Fails.** The DuckDB worker's `fetch(blob:)` is governed by **`connect-src`**, not `worker-src`. The page then **hangs** instead of throwing. |
    | Service worker | Works with **no CSP change at all** |
- **Decision.**
  - A ~60-line service worker answers the same-origin request `/engine/1.32.0/duckdb-eh.wasm`. The
    version is in the path, so an upgrade never serves a stale cached file.
  - It fetches the file from `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/dist/duckdb-eh.wasm`
    with `integrity: "sha256-TCIb+lnBHyTb11DnDJC5JS7KbuxWM5Nuai7HZuVf2Hk="`, `mode: "cors"`
    and `credentials: "omit"`.
  - The response is cached in Cache Storage (`engine-v1`).
  - The DuckDB worker's request is intercepted. M0 recorded `clientTypes: ["worker"]`.
  - Every load stage has a timeout, because a blocked load can hang silently.
  - **`worker-src 'self'` is enough.** All worker scripts are self-hosted files, so no
    blob-URL workers exist.
- **Consequences.**
  - No `blob:` anywhere in the CSP.
  - A tampered CDN file is refused by the browser's SRI check.
  - Warm loads skip the network: 1.2 s versus 7–45 s cold.
  - The first visit needs the service worker installed before the engine loads, costing
    62–125 ms to register.
  - If service workers are unavailable (for example, some private modes), the loader falls back
    to the direct CDN URL, which works under the same policy **without** the integrity check.
    The fallback is visible in the engine status details. *(Unverified in which browsers this
    occurs; checked in M1 on Firefox.)*
- **Implementation (M0 Part B).** `public/sw.js` and `src/engine/duckdb/`:
  - The loader first fetches the engine path itself (stage `engine-download`), so a failed download or
    SRI check is reported as such, not as a misleading wasm compile error. The service worker marks
    its responses with `X-DataMind-Engine`, so a fallthrough to the SPA's `index.html` is detected.
  - After a hard reload the page is uncontrolled, so the loader asks the active worker to claim it.
  - On activation the worker deletes other `engine-*` caches and entries for unpinned versions.
  - Concurrent requests share one download.
  - Measured: cold, warm, hard reload, the fallback and a tampered file (§7).
- **Status:** Accepted (measured, FEASIBILITY §3; implementation measured in M0 Part B, §7).

### ADR-020 — Self-host the DuckDB parquet extension
- **Context.**
  - Parquet is **not built into** duckdb-wasm 1.32.0. On first use it autoloads
    `https://extensions.duckdb.org/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm`.
  - Under the strict CSP that request is blocked, and DuckDB reports the misleading
    `RuntimeError: function signature mismatch` (measured).
  - Without Parquet there are no stored versions (ADR-006).
- **Decision.**
  - Serve the unmodified, signed extension (3,045,039 bytes, SHA-256 `22765c8f…4f55`) from our
    origin at `/duckdb-ext/v1.4.3/wasm_eh/`.
  - Set `custom_extension_repository` to it and run `LOAD parquet` explicitly at engine start.
  - A build script fetches the extension for the pinned DuckDB version and fails on a hash
    mismatch.
  - `allowUnsignedExtensions` stays `false`.
- **Alternatives rejected.**
  - Allowing `extensions.duckdb.org` in `connect-src` adds a third-party host for no benefit.
  - Arrow IPC files instead of Parquet would be larger, with no column statistics and no
    compression.
- **Consequences.**
  - No extra CSP host.
  - The extension loaded in 239–389 ms.
  - Every DuckDB upgrade must re-vendor every extension used. M0 saw `core_functions` (built
    in) and `parquet`; json and icu are not used yet.
- **Status:** Accepted (measured).

### ADR-021 — Version checksum: full-row SHA-256 (`dm-rowsha256-v1`)
- **Context.** The per-column aggregate checksum could not detect values moving between rows
  (review finding H2). The review proposed a sum of row hashes. The user asked for SHA-256 over a
  canonical serialization of complete rows, including stable row identifiers.
- **Decision.**
  - Use the canonical, length-prefixed, row-ordered SHA-256 specified in DATA_INTEGRITY §5.1.
  - The original file keeps its own independent byte SHA-256.
- **M0 throughput:**
  - 1M rows × 13 columns: 6.7 s
  - 5M rows × 13 columns: 33.5 s
  - The in-memory and Parquet checksums of the same data were equal.
- **Consequences.**
  - The checksum is computed in the background after a version commits.
  - The version shows "verifying…" until it completes.
  - Faster schemes, such as per-block SHA-256 in SQL with the block digests hashed in JS, may be
    evaluated in M1 under a new format id. The format id makes that safe.
- **Status:** Accepted.

### ADR-022 — Final Content-Security-Policy (no `'unsafe-eval'`, no `blob:`, one documented wildcard)
- **Decision.** The policy in ARCHITECTURE §10.1:
  - path-scoped jsDelivr, `huggingface.co/mlc-ai/`, `*.hf.co`, and the WebLLM model-library path
    until M7
  - `worker-src 'self'`
  - `script-src 'self' 'wasm-unsafe-eval'`
  - no `localhost` until M11, and then only port 11434
- **Evidence.**
  - Zero `script-src` violations across DuckDB and WebLLM, including inference with
    constrained JSON. So `'unsafe-eval'` is not technically necessary and is not added.
  - Hugging Face redirected weight downloads to `us.aws.cdn.hf.co` from this location.
- **The `*.hf.co` exception.** Hugging Face's CDN hostnames are regional and have changed over
  time: `cdn-lfs*.hf.co`, `cas-bridge.xethub.hf.co`, `*.aws.cdn.hf.co`. Exact hosts would break
  downloads elsewhere. `hf.co` is Hugging Face's infrastructure domain; user content is on
  `hf.space`.
- **Privacy claims** are restated to match what CSP does and does not cover (ARCHITECTURE §10.1,
  review finding H1).
- **Status:** Accepted.

### ADR-023 — One set of dataset limits, from measurements
- **Context.** Review finding H5: the "Supported" tier and the hard limits contradicted each
  other, and neither was measured.
- **Decision.**
  - The upper edge of the Large tier is the hard limit (ARCHITECTURE §9.2):
    - CSV: ≤ 5M rows, ≤ 400 MB, ≤ 60M cells
    - XLSX: ≤ 8M cells, ≤ 100 MB
  - Each bound sits at or just above a measured working point:
    - CSV: 5M rows / 379 MB, peaking at 2.6 GB in one process
    - XLSX: 7.2M cells / 94 MB, peaking at 1.28 GB
  - One `limits.ts` module holds them.
- **Status:** Accepted. Revisited after the M1 text-heavy fixture and an 8 GB-device run.

### ADR-024 — Pages project slug `datamind-analytics`; the origin is permanent
- **Context.**
  - The user decided to keep the product name DataMind, with the project slug
    `datamind-analytics`.
  - Browser storage is bound to the exact origin (review finding M13).
- **Decision.**
  - The production origin is `https://datamind-analytics.pages.dev`, fixed before the first
    public deployment.
  - The hostname had no DNS record on 2026-12-14. Availability is confirmed when the project is
    created; if the slug is taken, the user chooses the alternative.
  - Any later origin change (rename or custom domain) ships an export notice on the old origin
    first.
- **Status:** Accepted (OD-5 closed).

### ADR-025 — AI inference is optional (requirement, not a fallback)
- **Decision.**
  - Every deterministic feature, including Guided Ask, Auto-Insights and the deterministic
    narrator, works without WebGPU or a model (NFR-AI-001..003).
  - The whole v0.1 E2E suite must pass with WebGPU unavailable.
  - WebLLM is reachable only from the LLM worker.
- **Status:** Accepted.

### ADR-026 — Visual direction: IBM Plex Sans, JetBrains Mono, and Deep Mineral Teal
- **Context.** Before building M1 screens, a formal design review of the M0 shell checked
  typography, contrast, focus indicators and responsive shell behaviour against `UI_UX_SPEC.md`
  §11:
  - `@fontsource-variable/inter@5.3.2` (Google Fonts variable build) was measured in Edge on both
    `wght` and `standard` files to strip OpenType `cv05` and `zero`, leaving `1`/`l`/`I` weakly
    differentiated, and defaulted to proportional digits (`56.95` vs `86.63 px` for ten `1`s vs
    `8`s at 14 px).
  - The M0 blue accent (`oklch(0.5 0.16 262)`) was close to `info` badges and generic SaaS
    indigo templates, `src/ui/button.tsx` used a 50%-opacity outer focus halo (`2.24:1` light,
    `2.73:1` dark), `--input` border contrast (`1.48:1` light, `1.68:1` dark) sat below 3:1,
    and the shell lacked `768 px` collapsed and `375 px` mobile-drawer layouts.
- **Decision (approved by product owner, 2026-12-22).**
  - **UI typeface:** IBM Plex Sans Variable (`@fontsource-variable/ibm-plex-sans@5.3.1`, OFL-1.1),
    Latin and Latin-extended subsets only. Native tabular figures (`84.00 px` for 10 digits at
    14 px) and clear `1`/`l`/`I` and `0`/`O` disambiguation out of the box.
  - **Monospace typeface:** JetBrains Mono Variable (`@fontsource-variable/jetbrains-mono@5.3.1`,
    OFL-1.1), Latin and Latin-extended subsets only (`84.00 px` for 10 digits at 14 px).
  - **Accent colour (Deep Mineral Teal):** `oklch(0.46 0.095 196)` (`#006869`) in light mode
    (`6.60:1` on background, `6.32:1` primary-foreground on primary, `12.38:1` sidebar active
    label) and `oklch(0.74 0.095 196)` (`#57BEBE`) in dark mode (`8.81:1` on background,
    `8.20:1` on card, `8.92:1` primary-foreground on primary, `12.81:1` sidebar active label).
  - **Accessibility & shell fixes:** solid `2 px` `--ring` focus outline on buttons, accessible
    `--input` border contrast (`oklch(0.6 0 0)` = `3.95:1` light; `oklch(1 0 0 / 38%)` = `3.54:1`
    dark), `--info` and `--warning` status tokens (`>= 6.4:1` text contrast), aligned favicon,
    non-breaking `SHA-256`, `56 px` collapsed sidebar by default at `768–1023 px` (with `[`
    toggle), and mobile drawer below `768 px`.
- **Consequences.**
  - Combined self-hosted font size (`76.67 kB` + `55.59 kB` = `132.26 kB` in `dist/assets/`) is
    **`1.26 kB` smaller** than Inter alone (`133.52 kB`), while adding JetBrains Mono.
  - Zero CSP changes (`font-src 'self'`).
- **Status:** Accepted.

### ADR-027 — M2 Dataset Quality Profiling: factual metrics, lightweight SVG/CSS visuals, collision-safe duplicates, deterministic stride sampling, and Dexie v2
- **Context.** M2 adds read-only Dataset Quality Profiling (`FR-DQ-001`..`006`) across datasets up to
  DataMind's existing 5M-row / 60M-cell CSV and 8M-cell Excel hard limits without modifying original
  files or adding ECharts before M4.
- **Decision (approved by product owner, 2026-12-29).**
  - **Visualizations:** Use lightweight, accessible SVG/CSS distributions (`CompletenessBar`,
    `MiniHistogramSvg` with "View as table" toggle, `TopValuesBars`). Defer ECharts to M4.
  - **No arbitrary quality score:** Present factual issue counts by severity, completeness %,
    affected rows/columns, exact vs approximate labels, and limitations caveats.
  - **UI location:** Integrate the Quality Report inside the existing Dataset Detail **Quality** tab
    (`/library/$datasetId?tab=quality`), keeping `/cleaning` as `NotYetAvailable` until M3.
  - **Large-dataset strategy (`> 1,000,000` rows in `auto` mode):** Keep linear counts, null counts,
    min/max, mean, std dev, temporal bounds, and cast failures **exact across 100% of rows**; use
    DuckDB `APPROX_COUNT_DISTINCT` (HyperLogLog, labelled approximate) for distinct counts; use
    deterministic `_dm_row_id` modulo stride sampling (`((_dm_row_id - 1) % stride) = 0`, targeting
    `~100,000` rows) for quantiles, histograms, IQR/MAD outliers, and text pattern scans; batch wide
    tables at `<= 25` columns per SQL statement; support manual exact full-scan override with progress
    and cancellation.
  - **Collision-safe duplicate detection:** Exact duplicate rows (ignoring `_dm_row_id` and
    `_dm_src_ref`) and key uniqueness checks run a two-phase SQL query: 64-bit hash prefilter followed
    by full-column `GROUP BY` equality verification so hash collisions never create false positives.
    Auto-uniqueness checks cover single likely-identifier columns only; composite keys require
    explicit user selection.
  - **Reproducibility & persistence:** Retain explicit `asOfDate` (`YYYY-MM-DD`) on every report.
    Upgrade IndexedDB metadata to Dexie `version(2)` adding `profiles` and `evidence` tables
    (`EvidenceRecord` v1), preserving historical completed reports per version while never persisting
    cancelled or incomplete runs. Extend `deleteDatasetWithGc` to cascade-delete `profiles` and
    `evidence` without altering M1 shared-`Source` reference counting.
  - **Clean baseline fixtures & Python oracle:** Keep dedicated clean baseline fixtures
    (`quality_clean_baseline.csv`) asserting zero issues, verified alongside a dev-only Python
    reference oracle (`tests/oracle/generate.py`, `tests/oracle/expected/m2_profiles.json`).
- **Consequences.**
  - Main JS bundle remains well below the `350 KB` gzip cap (`213.45 kB` gzip; lazy Dataset Detail
    chunk `48.94 kB` gzip) and `dist/` stays at `5.73 MiB` (`largest 2.90 MiB < 24 MiB`).
  - Zero CSP changes and zero new runtime dependencies.
- **Status:** Accepted.

---

## 2. Superseded decisions (from the v0.1 server-based proposal)

| ID | Superseded choice | Replaced by |
|---|---|---|
| SUP-001 | Next.js frontend | ADR-003 Vite SPA |
| SUP-002 | Python + FastAPI backend, Uvicorn, SSE streaming, server jobs | ADR-001 browser-only; workers + IndexedDB job table |
| SUP-003 | Polars, Pandas, PyArrow | ADR-004 DuckDB-WASM + Arrow JS |
| SUP-004 | Native DuckDB file-based analytics | ADR-004/005 DuckDB-WASM |
| SUP-005 | SQLite metadata + Alembic migrations | ADR-006 Dexie with versioned schemas |
| SUP-006 | Server-side Parquet storage | ADR-006 OPFS |
| SUP-007 | openpyxl, python-calamine, xlrd, charset-normalizer | ADR-007 SheetJS; `TextDecoder` + chardet |
| SUP-008 | scikit-learn, statsmodels at runtime | ADR-011 JS/WASM libs; Python kept as a dev-only oracle |
| SUP-009 | LangGraph orchestration | ADR-010 own controller |
| SUP-010 | Ollama as the default AI provider | ADR-008 WebLLM default; ADR-009 Ollama optional |
| SUP-011 | openapi-typescript client generation | Removed (no HTTP API) |
| SUP-012 | ADR-005 "verify SHA-256, then instantiate from verified bytes" | ADR-019 service worker + SRI |
| SUP-013 | Per-column aggregate logical checksum | ADR-021 full-row SHA-256 |
| SUP-014 | Draft CSP with `blob:`, host-wide wildcards and `localhost:*` | ADR-022 final CSP |
| SUP-015 | Size tiers with separate, larger hard limits (2 GB CSV, 25M cells) | ADR-023 single measured limits |

---

## 3. Open decisions

| ID | Question | Recommendation | Decided by / when |
|---|---|---|---|
| OD-1 | Default model tier | **Superseded by OD-12 and ADR-018.** Qwen3.5-0.8B is dropped (measured); 1.7B/2B are unmeasured. | Closed 2026-12-15 |
| OD-2 | TypeScript 7 or 6 | **Decided: TypeScript 7.0.2** (measured, M0 Part B). `tsc --noEmit` passes over the app, the generated TanStack route tree, the build scripts and the configs in about 4 s, and a planted type error is reported. No installed package imports `typescript`, so the missing TS 7 JavaScript API breaks nothing: Vite 8, the TanStack Router plugin, Biome 2.6, Vitest 5 and Playwright 1.66 do not use it. | Closed 2026-12-15 |
| OD-3 | DuckDB-WASM stable 1.32.0 vs newer dev build | **Decided: stable 1.32.0** (DuckDB v1.4.3). S1 found no blocking bug. The parquet issue is solved by ADR-020. | Closed 2026-12-15 |
| OD-4 | GitHub repository public or private | **Decided: public** (user, 2026-12-14) | Closed |
| OD-5 | Pages project name, which sets the subdomain | **Decided: `datamind-analytics`** (user, 2026-12-15). The product name stays DataMind (ADR-024). Availability confirmed on 2026-12-15, when the project was created. | Closed |
| OD-6 | Advanced analytics engine (JS/WASM vs Pyodide) | JS/WASM + oracle (ADR-011) | M8 spike |
| OD-7 | Cross-origin isolation for threads | Not in v1 | After M4 benchmarks |
| OD-8 | Low disk space on drive C: | **Resolved.** The user freed space (10.7 GB free). Spike profiles, fixtures and the npm cache live on D:. | Closed |
| OD-9 | Self-host WebLLM model libraries on Pages instead of raw.githubusercontent.com | **Decided: yes, in M7** (review finding M9). They are pinned by hash, and the CSP source is then removed. | Closed (work in M7) |
| OD-10 | Decision-tree implementation (FR-AN-011) | `ml-cart` (MIT) vs own CART, both checked against the scikit-learn oracle | M8 spike |
| OD-11 | `style-src 'unsafe-inline'` | **Decided: keep it** (measured, M0 Part B). Without it the shell renders with zero violations, but opening a Radix dropdown menu raised two `style-src-elem` violations per open: Radix's scroll lock (`react-remove-scroll`) inserts a `<style>` element whose content depends on the scrollbar width, so a fixed hash cannot allow it, and a static nonce on a static site would be public. Every modal Radix component (dialogs, menus) uses the same mechanism. React `style` props are not affected. The remaining risk is CSS injection, which needs injected markup; React renders data as text only. | Closed 2026-12-15 |
| OD-12 | Whether free-text Ask is the default entry, and whether WebLLM stays in v0.1 | **Decided: ADR-018** (user, 2026-12-15). WebLLM stays in v0.1 as an optional feature labelled Experimental. Guided Ask and the deterministic narrator are the defaults, the model never loads automatically, no model size is promised until measured, and a lost GPU turns AI off until reload. The M7 tier gate can promote a tier later. | Closed 2026-12-15 |
| OD-13 | License of the public repository | **Decided: MIT** (user, 2026-12-15). Commits use the GitHub no-reply address. | Closed 2026-12-15 |
| OD-14 | Cache policy for `/assets/*` | **Decided: no long-lived caching; hashed assets use the Pages default** (user, 2026-12-15; measured, FEASIBILITY §9). Pages applies `_headers` to the SPA fallback, so the old one-year `immutable` rule also cached `index.html` under the name of any missing asset. The rule is removed, and a unit test fails if any rule sets `immutable` or a non-zero `max-age`. Assets are now `max-age=0, must-revalidate` with an ETag. On a return visit the browser revalidates the 8 hashed assets with 304s (about 0.87 KB each). Measured over 14 interleaved runs per policy on the Pages preview: shell visible 240 ms with the rule against 247 ms without it, engine ready 2,119 ms against 2,134 ms (medians, within run-to-run noise). | Closed 2026-12-15 |
| OD-15 | Real 404 responses for missing files under `/assets/` | **Decided: adopted** (user, 2026-12-15; commit `09eb46c`). `public/assets/404.html` makes Pages answer a missing `/assets/…` file with 404, `no-store` and the full security headers, while app routes keep the SPA fallback. `scripts/serve-dist.ts` applies the same rule, and an E2E test covers both cases. Verified locally and on the Pages preview (FEASIBILITY §9.3, §9.5). A stale chunk now fails with a clear 404 instead of HTML parsed as a script. | Closed 2026-12-15 |
| OD-16 | Scope of Tailwind's class detection | **Decided: adopted** (user, 2026-12-15; commit `07f227d`). `src/index.css` uses `source(none)` with `@source` entries for `src/` and `index.html`. From a clean install, a docs-only edit changed 13 of 23 `dist/` files before and 0 of 23 after. The CSS lost 16 selectors that only the docs had produced, and none that the app uses. On Cloudflare, a docs-only commit deployed with all 23 served files byte-identical (FEASIBILITY §9.4, §9.5). | Closed 2026-12-15 |

---

## 4. Tensions in the requirements (critical review)

1. **"Full-fledged conversational AI analyst" vs. "zero-cost, in-browser model".**
   - A 0.8B–4B model with a 4k context will not match large hosted models at open-ended
     reasoning.
   - **Resolution:** deterministic playbooks carry the analysis, and the model maps intent and
     writes short narrative.
   - The product must say this honestly. Positioning rests on evidence and privacy, not on
     model intelligence.
2. **"Public SaaS-like product" vs. "per-visitor model download".**
   - Every visitor who wants AI downloads 0.45–2.4 GB, on their own hardware.
   - **Resolution:** the AI is opt-in, and the full analytics value is available without it.
     Expect many visitors never to enable AI.
3. **"Regardless of column order or spreadsheet structure".**
   - Fully automatic interpretation of arbitrary layouts (multiple tables per sheet, pivoted
     reports, merged data cells) is not reliable.
   - **Resolution:** detection with confidence levels, plus a manual correction UI, plus honest
     errors. "Universal compatibility" is never claimed.
4. **"Power BI-inspired dashboards" plus advanced ML plus a cleaning studio plus agent plus
   reports**, for one developer.
   - This is several products' worth of scope.
   - **Resolution:** v0.1 is strictly defined (ROADMAP §3). Advanced ML, cross-filtering,
     dataset comparison and Ollama come after the end-to-end path works.
5. **"Inspect my hardware before choosing a model".**
   - In a hosted, browser-based product, the model runs on each *visitor's* device. The
     developer's laptop (Intel UHD 620) is a useful **low-end test device**, not the target.
   - **Resolution:** a runtime capability probe and tiering.
6. **Persistence expectations.**
   - Browser storage is not a database server. It can be evicted, especially by Safari's 7-day
     rule.
   - **Resolution:** workspace export as a first-class feature, persistence requests, and clear
     UI copy.

---

## 5. Risk register

| ID | Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|---|
| R1 | In-browser model quality is too low for useful narratives | High | Medium | Deterministic playbooks and narrator, constrained enums, editable interpretation, eval gating |
| R2 | The development laptop's UHD 620 is too slow and unstable to evaluate AI. **Measured:** 40–60 s per Interpret call, and GPU resets (R23). | Certain | Medium | Fake provider for all controller logic and CI. Evals on a second device with a stronger GPU. Without one, short, spaced eval runs on this laptop that report resets. |
| R3 | Low space on drive C: (10.7 GB free after cleanup). The model cache and OPFS live in the user's browser profile on C:. | Medium | Medium | Spike and test profiles on D:. Test the Quality tier (2.4 GB) only with more than 5 GB free. |
| R4 | DuckDB-WASM stable lags (1.32.0, Dec 2025). npm `latest` is a dev build. | Medium | Medium | Exact pin, full engine test suite on upgrade |
| R5 | jsDelivr or Hugging Face outages or policy changes break the engine or model loading | Low | High | The service-worker engine cache from M0 (ADR-019) means only first visits depend on jsDelivr. Clear error states. A second SRI-checked mirror (unpkg) is an option. |
| R6 | Browser storage eviction loses work | Medium | High | **Measured:** `persist()` is denied on a fresh Chromium profile, and `estimate()` hides the real quota. So: export prompts after the first import and after N changes, honest persistence copy, and `QuotaExceededError` handling on every write. |
| R7 | Excel parsing memory blow-ups | Medium | Medium | Size and cell limits, dense mode, CSV suggestion, worker termination |
| R8 | Statistical correctness in JS/WASM libraries | Medium | High | Python oracle tests with documented tolerances and method alignment |
| R9 | JS numeric precision and timezone bugs | Medium | High | DECIMAL/BigInt boundary rules, no `new Date(string)`, dedicated tests |
| R10 | WebGPU cannot be exercised in CI | Certain | Medium | Fake provider in CI, manual evals with committed baselines |
| R11 | Supply-chain or XSS compromise of the static bundle exposes every user's local data | Low | Critical | Strict CSP allowlist, pinned dependencies, audit, minimal dependency set |
| R12 | Scope overrun | High | High | Milestone gates and the v0.1 definition. No feature starts before the previous exit criteria pass. |
| R13 | Single-threaded DuckDB is slow on low-end devices | Medium | Medium | Size tiers, Parquet pushdown, cross-origin isolation later |
| R14 | WebGPU gaps on Linux, older Firefox and some GPUs | Medium | Low | Capability detection, Guided Ask |
| R15 | TypeScript 7 toolchain immaturity | Medium | Low | Fall back to TS 6 (OD-2) |
| R16 | Name collision ("DataMind" is a widely used name) | Medium | Low | The slug is distinct (`datamind-analytics`). Check for name or trademark conflicts before public promotion. |
| R17 | Changing the origin later strands every user's local data (review finding M13) | Low | High | ADR-024: the origin is fixed before the first public deploy; any change ships an export notice first |
| R18 | Hugging Face changes its CDN hostnames to something outside `*.hf.co`, and model downloads fail under the CSP | Low | Medium | A download error that names the blocked host (from the `securitypolicyviolation` event), a CSP update in one line, and the E2E model-download test before each release |
| R19 | WebLLM model libraries come from a mutable GitHub branch | Medium | Medium | Self-host pinned copies in M7 (OD-9) |
| R20 | A blocked or failed engine-stage load hangs silently, or reports a misleading error (both observed in M0) | Medium | Medium | Stage timeouts, explicit `LOAD parquet` at start, and status details naming the stage |
| R21 | Microsecond timestamps lose precision through Arrow JS (measured) | Medium | Medium | Timestamps are formatted in SQL or fetched as `epoch_us`. A unit test covers it. |
| R22 | The in-browser model is too slow on integrated GPUs for a pleasant Ask experience. **Measured** on the UHD 620 (about 2 min per question). | High | Medium | Guided Ask as default where the tier gate fails, the deterministic narrator, and visible progress and cancel |
| R23 | WebLLM inference triggers a GPU driver reset (Windows TDR) on integrated GPUs. **Observed repeatedly in M0** on the UHD 620, intermittently, on ordinary 585-token calls: the device is lost, the engine is disposed, and the reset affects the whole machine's display for a moment. | High (on the UHD 620; rate in FEASIBILITY §6) | High | Model loads only on explicit user action; one model at a time (Web Lock); on `device.lost` switch to Guided Ask, never auto-reload, and keep the model off after a second loss in a session (AGENT_DESIGN §14) |
| R24 | Cloudflare steers new Git-connected projects to Workers Builds. The Pages docs say "For new Git-connected web applications, use Workers Builds", and the dashboard's Create menu now offers Pages only through a secondary page. No deprecation of Pages is announced (checked 2026-12-15). | Medium | Medium | Stay on Pages as approved (ADR-024, OD-5). The app depends only on static hosting, `_headers` and the SPA fallback, which Workers static assets also provide, so a later move is a hosting change, not a code change. It would change the URL (to `*.workers.dev` under the account subdomain) and needs a DECISIONS entry and user approval. Re-check the Pages docs at each milestone. |

---

## 6. Verification log (2026-12-14, extended 2026-12-15)

The following was checked during blueprint preparation. Re-verify when upgrading.

| Fact | Source / method |
|---|---|
| Cloudflare Pages Free limits (ADR-002) | developers.cloudflare.com/pages/platform/limits (modified 2026-11-28); changelog 2026-01-23 (Free stays at 20,000 files) |
| DuckDB-WASM versions and `.wasm` sizes | `npm view` dist-tags; jsDelivr package API for 1.32.0 |
| WebLLM 0.2.89 models, VRAM, 4,096 context, function-calling list, `ResponseFormat` | Inspected the published npm package (`lib/index.js`, `chat_completion.d.ts`) |
| Model download sizes | Hugging Face API file listings for `mlc-ai/*-MLC` repos |
| Qwen3.5 license | Hugging Face model tags (`license:apache-2.0`) |
| SheetJS CE 0.20.3 (Apache-2.0); npm `xlsx` frozen at 0.18.5 | cdn.sheetjs.com package.json; `npm view xlsx` |
| WebGPU browser support | web.dev "WebGPU is now supported in major browsers" |
| Chrome Local Network Access prompt (Chrome 142) | developer.chrome.com/blog/local-network-access |
| Frontend package versions and licenses | `npm view` (react 19.3.1, vite 8.4.3, typescript 7.0.2, tailwindcss 4.3.5, echarts 6.1.0, dexie 4.4.7, zod 4.6.7, vitest 5.1.2, @playwright/test 1.66.0, and others) |
| Python 3.14 oracle stack has Windows x64 binary wheels | `uv pip compile --python-version 3.14 --python-platform x86_64-pc-windows-msvc --only-binary :all:` resolved numpy 2.5.5, pandas 3.1.2, scipy 1.18.1, scikit-learn 1.10.0, statsmodels 0.15.0, and others |
| Chromium reports a static quota (`usage + 10 GiB`) since Chrome 133 | blink-dev PSA "Predictable reported storage quota" (groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs), checked 2026-12-15; matches the M0 measurement |
| Hugging Face CDN hostnames are regional and have changed over time (`cdn-lfs*.hf.co`, `cas-bridge.xethub.hf.co`, `*.aws.cdn.hf.co`) | Hugging Face forum threads on download allowlists (discuss.huggingface.co/t/30486, /t/114653) and vendor air-gap docs (Cloudera), checked 2026-12-15; `us.aws.cdn.hf.co` observed in M0 |
| duckdb-wasm 1.32.0 autoloads parquet from `extensions.duckdb.org/v1.4.3/wasm_eh/` | Observed in M0 (CSP report and network log); the file is served with `Access-Control-Allow-Origin: *` |

## 7. Measured results (M0, 2026-12-14/15)

Measured on the development laptop (i7-8665U, 32 GB, Intel UHD 620) in Edge 159 unless noted.
Method and raw numbers are in [FEASIBILITY.md](FEASIBILITY.md). Only measured values appear in
this table.

| Measurement | Value | FEASIBILITY |
|---|---|---|
| DuckDB engine load, cold (service worker + SRI, network-bound) / warm | 5.2–40.9 s / 1.18 s | §3.2 |
| Engine wasm transfer (brotli from jsDelivr) | 5,186,702 bytes for the 34,242,586-byte file | §3.2 |
| Parquet extension load (self-hosted) | 239–389 ms | §4.3 |
| 1M-row grouped aggregation p50 (in memory / OPFS Parquet) | 28–42 ms / 16–159 ms | §4.1 |
| 5M-row grouped aggregation p50 (in memory / OPFS Parquet) | 121–233 ms / 37–379 ms | §4.1 |
| CSV import to v1 Parquet, 1M rows / 75 MB | 7.0 s (+ 6.7 s row checksum) | §4.2 |
| CSV import to v1 Parquet, 5M rows / 379 MB | 36.4 s (+ 33.5 s row checksum), peak 2.6 GB in one process | §4.2 |
| SheetJS full parse 50k / 300k / 600k rows (0.6M / 3.6M / 7.2M cells) | 3.3 s / 18.6 s / 42.8 s; peak 686 MB and 1,276 MB in one process for the two larger files | §5 |
| WebGPU adapter on UHD 620 | Real adapter, `shader-f16` ✓, 2 GiB max buffer (Edge and Chrome, headed and headless) | §2 |
| `persist()` on a fresh Chromium profile | `false` (no prompt) | §7 |
| `estimate().quota` | Always `usage + 10 GiB` (static) | §7 |
| OPFS worker sync handle, 256 MB | write 893 MB/s, read 2,726 MB/s | §7 |
| CSP: `'unsafe-eval'` needed? `blob:` needed? | No and no (zero violations with the service-worker loader) | §3 |
| WebLLM load under the final CSP (enforced, `*.hf.co`) | 0 CSP reports, including a full 1.08 GB cold download | §6.4 |
| WebLLM cold / warm load, Qwen3.5-0.8B | 119.9 s (network-bound) / 3.2–5.7 s | §6.2 |
| Decode speed, 0.8B / 1.7B (UHD 620) | 5.0–6.3 / 4.1 tokens/s | §6.3 |
| Interpret call end to end, 0.8B (585-token prompt) | 39.6–61.7 s | §6.3 |
| XGrammar compile, Interpret / Narrate schema, with vs without length/count keywords | 43.2 s / 92.8 s vs 0.64–1.51 s / 0.45–0.73 s | §6.5 |
| Think prefix with `enable_thinking: false` (Qwen3.5) | Present in 13 of 13 outputs | §6.5 |
| Qwen3.5-0.8B Interpret accuracy (10 questions) | Scope 0/10, intent 4/8, column mapping 1/7 | §6.6 |
| GPU driver resets (TDR) during WebLLM runs | 6 in 6 runs after a first clean 27-call run; in-page recovery failed 3 of 3 | §6.7 |

**M0 Part B (2026-12-15)**, production build served locally by `scripts/serve-dist.ts` with the enforced
`_headers`, Edge 159, measured by the Playwright smoke test (`tests/e2e/smoke.spec.ts`). The Pages
preview numbers follow in the second table.

| Measurement | Value | Source |
|---|---|---|
| Engine load through the app shell, cold (includes the jsDelivr download) / warm | 4.6–4.7 s / 1.6–1.8 s; 3.5–3.8 s in screenshot runs. One cold run of the WebGPU-hidden test took 1.1 min against 4.7–5.9 s in four other runs; the cause was not isolated (likely the CDN). | smoke test log |
| Hard reload (Shift+F5 through CDP `Page.reload ignoreCache`) | The page starts uncontrolled; the loader asks the active service worker to claim it; the engine reaches ready | smoke test |
| No service worker (API hidden) | The direct-URL fallback reaches ready under the same enforced CSP with zero violations; the status details say the file was not integrity-checked (U10, Chromium only) | smoke test |
| Tampered engine bytes in place of the jsDelivr response | Refused by the service worker's SRI check; the status reads "Downloading the analysis engine failed: … integrity check failed"; nothing is cached (U14, Chromium only) | smoke test |
| A CSP violation inside the service worker (jsDelivr removed from `connect-src`) | Reported only through `report-uri`, not on the page console or the service worker console; the engine fails with a stated reason | one-off probe |
| `style-src` without `'unsafe-inline'` | Shell: 0 violations. Opening the Radix dropdown: 2 `style-src-elem` violations per open | OD-11 |
| TypeScript 7.0.2 `tsc --noEmit` | Passes in about 4 s over 31 files | OD-2 |
| `dist/` | 22 files, 4.41 MiB in total, largest 2.90 MiB (the parquet extension). Main JS 435 KB (144 KB gzip); DuckDB JS in a lazy 191 KB chunk (44 KB gzip) plus its 773 KB worker; Inter Latin fonts 133 KB | build output |
| `npm audit` | 0 vulnerabilities, runtime and all dependencies | 2026-12-15 |

**M0 Part B on the Pages preview (2026-12-15)**: deployment `529d272a.datamind-analytics.pages.dev` of commit
`c887d4e`, Edge 159 from the dev laptop, `DM_BASE_URL` smoke run plus a cold-load script that records request
timings, including the service worker's fetch. This verifies U2 for the engine.

| Measurement | Value | Source |
|---|---|---|
| Smoke suite against the preview | 8 of 8 pass in 1.3 min, zero CSP violations on the page channels, every request inside the allowlist. The local `report-uri` collector does not exist on Pages, so a violation inside the service worker would be seen only as a failed engine load. | `DM_BASE_URL` run |
| Engine load, cold / warm | Cold 4.3, 4.3 and 4.7 s in three runs; warm 1.8 s. The smoke run's cold load, the first load after the deploy, took 22.3 s; its cause was not captured. | cold-load script, smoke log |
| Cold-load breakdown | Engine wasm from jsDelivr through the service worker: 5,068 KiB transferred (compressed), 2.1–2.2 s, first byte after 0.54–0.58 s. Parquet extension from Pages: 666 KiB transferred (2.90 MiB file, compressed by Pages), 0.22–0.24 s. App JS and fonts: under 0.15 s each. | cold-load script |
| Headers on `/`, a deep link, `/sw.js`, the extension and a missing path | All carry the exact §10.1 CSP and the other `_headers` values. `/sw.js` is `no-cache`; the extension is `application/wasm`. Pages adds `Access-Control-Allow-Origin: *` to every response (harmless: everything served is public static files and no credentials are used) and `X-Robots-Tag: noindex` on preview URLs. | `curl` |
| SPA fallback | Unknown paths, including `/library`, `/_headers` and `/engine/1.32.0/duckdb-eh.wasm` without the service worker, return `index.html` with status 200. A missing `/assets/…` file also returned `index.html`, **with the one-year `immutable` header** from the `/assets/*` rule. Fixed by OD-14: it now carries `max-age=0, must-revalidate`. | `curl` |
| Asset caching and 404 experiments | See FEASIBILITY §9: headers after OD-14, return-visit timings with and without the one-year rule, the `/assets/404.html` experiment (OD-15), and the Tailwind scanning finding (OD-16) | FEASIBILITY §9 |

**M0 production (2026-12-16)**: `https://datamind-analytics.pages.dev`, deployment `77dd0c19` of the merge commit
`50db650`, Edge 159 from the dev laptop.

| Measurement | Value | Source |
|---|---|---|
| Files served | All 23 identical (status and SHA-256) to the verified PR head preview `bf74c52e` | deployment comparison script |
| Headers | The CSP on `/` is byte-identical to `public/_headers`. Every path tested (`/`, `/library`, a nested app path, a missing asset, `/sw.js`) carries the other security headers. No `X-Robots-Tag` (Pages adds it to previews only). `http://` redirects to `https://` with a 301. | `curl` |
| 404 and SPA fallback | A missing `/assets/` file gets 404 with `no-store`; `/library` and `/library/some/deep/path` get the app with 200 | `curl`, smoke suite |
| Smoke suite | 9 of 9 pass in 48 s, zero CSP violations, every request inside the allowlist | `DM_BASE_URL` run |
| Engine load, cold / warm | Cold 3.7, 4.3 and 6.7 s (three runs) and 4.3 s in the smoke run; warm 1.5 s. The slow cold run spent 4.3 s on the jsDelivr engine download, against 1.7–1.8 s in the others, with the same 5,068 KiB transfer and about 470 ms to first byte. So cold-load variance comes from jsDelivr's throughput, not from Pages. The parquet extension from Pages took 0.23–0.26 s each time. | cold-load script, smoke log |

**M1 visual direction and shell improvements (2026-12-22)**, production build (`feat/m1-data-ingestion`, ADR-026):

| Measurement | Value | Source |
|---|---|---|
| Self-hosted fonts in `dist/assets/` | IBM Plex Sans Variable (`45.71 + 30.96 = 76.67 kB`) + JetBrains Mono Variable (`40.40 + 15.19 = 55.59 kB`) = **132.26 kB** total (−1.26 kB vs Inter alone at `133.52 kB`) | `npm run build` |
| `dist/` totals | 25 files, 4.42 MiB total; main JS `440.59 kB` (`145.95 kB` gzip); CSS `35.50 kB` (`7.88 kB` gzip) | `npm run build` |
| Accent & token contrast (Edge 159) | Light `--primary` (`#006869`): `6.60:1` on bg, `6.32:1` fg-on-primary; Dark `--primary` (`#57bebe`): `8.81:1` on bg, `8.20:1` on card, `8.92:1` fg-on-primary; `--input`: `3.95:1` light, `3.54:1` dark (`3.30:1` on card); `--info` `6.48:1` / `8.80:1`; `--warning` `6.45:1` / `9.52:1` | contrast probe |
| Responsive layout (`1440`, `1024`, `768`, `375` px; light & dark) | 0 horizontal overflow on `documentElement` and `<main>`; `768 px` defaults collapsed (`56 px`); `375 px` uses mobile drawer; `"SHA-256"` stays single-line (`1` rect); solid `2 px` `--ring` focus outline on buttons | `verify-shell` + `shell.spec.ts` |
| U9: `FileSystemHandle.move()` after DuckDB Parquet write + `dropFile()` (Edge 159) | **`method=move` succeeded** (`301`-byte Parquet written to `opfs://tmp/...`, dropped, moved to `/p/default/ds/.../v/...parquet`, queried via `read_parquet`) | `tests/browser/storage.test.ts` |
| U7: Cheap XLSX `<dimension>` pre-parse + `hash-wasm` streaming in worker (Edge 159 & Node) | **Rejected `A1:H1100000` (8.8M cells) with `OVER_LIMIT` before `import('xlsx')`** (`loadXlsx` spy = `0` calls in Node; `< 10 ms` inside real ingest Web Worker); `hash-wasm` SHA-256 matched WebCrypto | `detect.test.ts`, `ingest-worker.test.ts` |
| U8 & `dm-rowsha256-v1` parity (Node DuckDB-WASM 1.4.3 & Edge 159) | Self-hosted `parquet.duckdb_extension.wasm` loaded in Node `@duckdb/duckdb-wasm`; golden SHA-256 (`903bb919b5eb8403dc21b32a8d93bb956c2c9153c52342ab060fc418045cf3e3`) matched `node:crypto` and DuckDB `strlen`/Parquet streaming; full browser CSV/XLSX import, sidecar capture, replay (I3), integrity tamper check, and Condition 5 shared-`Source` GC verified | `checksum.test.ts`, `sql-compiler.test.ts`, `tests/browser/pipeline.test.ts` |
| `U3` (Firefox M1 E2E & OPFS) | **Passed locally (`firefox-1586`)**: CSV/Excel import, multi-sheet GC, synthetic samples, shell/a11y, and 7/9 smoke checks (2 CDP/SW-interception skips; zero server CSP reports) | `npm run e2e -- --project=firefox` |
| `U4` (Playwright WebKit `webkit-2405`) | **Smoke & shell verified (`smoke.spec.ts` 7 passed / 2 Chromium-only skips + `shell.spec.ts` passed; 0 CSP violations, cold/warm DuckDB+Parquet via SW, `U10` fallback).** OPFS ingestion (`import.spec.ts`, `samples.spec.ts`) blocked in Playwright WebKit: default ephemeral `browser.newContext()` rejects `navigator.storage.getDirectory()` with `UnknownError`, and persistent contexts reject `FileSystemFileHandle.createWritable()` with `UnknownError` (Windows Playwright WebKit also rejects worker `createSyncAccessHandle()` with `NotSupportedError`). **Real macOS Safari ingestion remains unverified.** | `DM_ENABLE_WEBKIT=1 npx playwright test --project=webkit tests/e2e/smoke.spec.ts tests/e2e/shell.spec.ts` |
| `U5` (1M-row text-heavy CSV) | **Passed**: `text_heavy_1m.csv` (145.58 MB, ~125-char strings) preview `3,910 ms`, import `16,386 ms`, JS heap `69.7 MiB`, 0 CSP violations | `npm run bench` |
| `csv_retail_5m` (5M × 12, 60M cells) | **Passed** after removing redundant window sort & eagerly dropping staging tables: 397.35 MB preview `12,592 ms`, import `182,950 ms`, 0 CSP violations | `npm run bench` |
| Production `dist/` (M1 final) | `41` files, `5.60 MiB` total, largest `duckdb-ext\v1.4.3\wasm_eh\parquet.duckdb_extension.wasm` (`2.90 MiB` < `24 MiB`) | `npm run build` |
| `U2` (Pages preview `64012caf.datamind-analytics.pages.dev`, `32407e3`) | **24 passed, 2 skipped (Chromium-only CDP/SW checks)** across Chromium (cold `9.9 s`, warm `5.1 s`) & Firefox (cold `13.8 s`, warm `5.3 s`): `_headers` CSP byte-equal, CSV/XLSX import, multi-sheet GC, synthetic samples, OPFS/IndexedDB persistence, zero CSP violations | `DM_BASE_URL=... npm run e2e` |

**M2 Dataset Quality Profiling (2026-12-29)**, production build (`feat/m2-data-quality`, ADR-027):

| Measurement | Value | Source |
|---|---|---|
| `dist/` totals (M2) | `41` files, `5.73 MiB` total; main JS `666.27 kB` (`213.41 kB` gzip <= `350 kB` NFR-PERF-002); lazy `$datasetId` chunk `185.81 kB` (`48.94 kB` gzip); largest `parquet.duckdb_extension.wasm` (`2.90 MiB` < `24 MiB`) | `npm run build` |
| Python reference oracle parity (5 fixtures) | Exact match on counts, nulls, distincts, min/max, empty rows, exact duplicates, IQR/MAD outlier counts; `<= 1e-9` relative tolerance on mean, `STDDEV_SAMP`, linear quantiles, IQR, MAD | `src/engine/profile/profiler.test.ts` |
| M2 benchmark: `csv_100k_x_20` (13.85 MB, exact) | Import `13,462 ms`, profile **`10,244 ms`**, main JS heap `15.8 MiB`, 0 CSP violations | `npm run bench:m2` |
| M2 benchmark: `csv_text_heavy_1m` (145.58 MB, exact) | Import `17,129 ms`, profile **`35,108 ms`**, main JS heap `11.2 MiB`, 0 CSP violations | `npm run bench:m2` |
| M2 benchmark: `csv_retail_5m_x_12` (397.35 MB, auto sampled + exact linear + exact hash-prefiltered dupes) | Import `151,402 ms`, profile **`56,540 ms`**, main JS heap `11.7 MiB`, 0 CSP violations | `npm run bench:m2` |
| Node test suite (`npm test`) | `26` test files, `191/191` passed (`51/51` fixtures, `6/6` DuckDB profiler/oracle/collision/sampling/cancel, `18/18` security-policy, `15/15` loader) | `npm test` |
| Browser integration (`npm run test:browser`) | `4` test files, `14/14` passed (Dexie `v1 -> v2` migration, OPFS Parquet immutability, historical report preservation, cancellation isolation, GC cascade) | `npm run test:browser` |
| Local E2E (`tests/e2e/quality.spec.ts`, enforced `_headers` CSP) | Passed on Chromium (`1/1`, `1.4 m`) and Firefox (`1/1`, `29.1 s` on retry after transient jsDelivr `NetworkError`): zero CSP violations, zero disallowed requests or canary leaks, zero serious/critical axe violations (light & dark), zero horizontal overflow at `1440`/`768`/`375` px | `npx playwright test tests/e2e/quality.spec.ts` |
| Pages preview (`https://8e672e54.datamind-analytics.pages.dev`, `3125bda`) | **26 passed, 2 skipped (Chromium-only CDP/SW checks)** across Chromium (cold `7.1 s`, warm `3.7 s`) & Firefox (cold `7.6 s`, warm `3.8 s`). Earlier `25ded9ad` run exposed a `loader.ts` timeout asymmetry on `cdn-direct` fallback (`60 s` instead of `180 s`, fixed in `3125bda` with `loader.test.ts` regression) and `6` Firefox SW `NS_ERROR_FAILURE` aborts during `82–98 s` ISP jsDelivr throttling (`sw.js` SRI buffering vs Firefox's ~60 s `FetchEvent` limit). | `DM_BASE_URL=https://8e672e54.datamind-analytics.pages.dev npm run e2e` |
| PR #4 CI diagnosis (`52596250682`, `ubuntu-24.04`) | (1) `ci` failed in Chromium (`export-quality-csv`) and Firefox (`export-quality-html`) because `DropdownMenuContent` / `DropdownMenuSubContent` kept Radix `Presence` + `DismissableLayer` mounted for `100 ms` (`data-closed:animate-out`), so reopening the trigger within `< 90 ms` toggled `open` `false -> true -> false` (`repro-fast-click.mjs` reproduced at `10–70 ms`). Removed `data-closed:animate-out` classes in `src/ui/dropdown-menu.tsx` so close unmounts synchronously (all `10–150 ms` reopens open cleanly) and added immediate reopen regression to `quality.spec.ts`. (2) `webkit-best-effort` failed at `shell.spec.ts:36` because Linux WebKitGTK includes `<a href="#main">` in `Tab` order while Windows/macOS WebKit skips `<a>`; updated the WebKit branch to step past `skipLink` when focused while keeping Chromium/Firefox strict. | `npm run e2e` + `webkit` check |

## 8. Unverified assumptions register

These statements are relied on but **not measured**. Each has an owner milestone. Assumptions
are moved to §7 only when measured.

| ID | Assumption | Why it matters | Verify in |
|---|---|---|---|
| U1 | `*.hf.co` covers every region's Hugging Face CDN host (only `us.aws.cdn.hf.co` was observed) | Model downloads elsewhere | M6. The download error names the blocked host, so failures are visible (R18). |
| U2 | Engine and storage behave the same on the real `pages.dev` origin (HTTPS, HTTP/2, Pages headers) as on `localhost` | Everything | **Measured on M0 Part B & M1 Pages preview (`64012caf.datamind-analytics.pages.dev`)** (§7): 24/24 Chromium & Firefox E2E/OPFS/CSP checks passed |
| U3 | Firefox: OPFS, `createSyncAccessHandle`, service-worker interception of worker requests, and DuckDB load under the same CSP | Core support (NFR-COMP-001) | **Measured locally in M1 (`firefox-1586`)** (§7, FEASIBILITY §10.3); blocking CI job enabled in `.github/workflows/ci.yml` |
| U4 | Safari/WebKit behaviour (storage eviction, OPFS, service worker) | Best-effort support | **Partially measured in M1 (`webkit-2405`)** (§7): `smoke.spec.ts` (CSP, DuckDB+Parquet, SW, `U10`) and `shell.spec.ts` run non-blocking in CI (`.github/workflows/ci.yml`, `webkit-best-effort`). Playwright WebKit cannot run OPFS ingestion tests (`getDirectory()` fails in ephemeral contexts; `createWritable()` fails even in persistent contexts). **Real macOS Safari ingestion & OPFS storage behaviour remain unverified** until tested directly on macOS Safari (do not claim complete Safari ingestion support). |
| U5 | Large-tier limits hold for text-heavy data (long strings) | Memory crashes inside the "accepted" range | **Measured in M1 Step 6** (§7, FEASIBILITY §10.1): `145.58 MB` imported cleanly in `20.3 s` E2E (`69.7 MiB` main JS heap) |
| U6 | Large-tier limits hold on 8 GB-RAM devices | Same | M8 or on user report; warning based on `deviceMemory` until then |
| U7 | The cheap XLSX `<dimension>` read works before a full parse | Rejecting oversize workbooks quickly | **Measured in M1 Step 2** (§7); `readXlsxDimensionsCheap` rejects `>8M`-cell workbooks before `xlsx` loads |
| U8 | The parquet extension loads in the Node duckdb-wasm build for engine tests | Test design | **Measured in M1 Step 3** (§7); `tests/helpers/duckdb-node.ts` loads `parquet` via loopback repo and workspace-local cache |
| U9 | `FileSystemHandle.move()` works on a file DuckDB has written, after `dropFile` | Commit protocol | **Edge 159 measured in M1 Step 1** (§7); copy+delete fallback tested for unsupported engines |
| U10 | Without a service worker (private modes, some browsers), the direct-URL fallback works under the same CSP | Engine availability | **Chromium (M0 Part B) & Firefox (M1) measured** (FEASIBILITY §10.3); WebKit via CI job |
| U11 | Model speed and accuracy on mid-range and discrete GPUs (only the UHD 620 was measured) | Tier recommendations for typical visitors | M6 (any second device available), otherwise stated as unknown in the UI |
| U12 | WebLLM reuses the KV cache for a shared system-prompt prefix across independent requests | Prefill dominates latency | M6 |
| U13 | WebLLM model weight files are content-addressed and integrity-checked | Supply chain (ARCHITECTURE §10.2) | M7 |
| U14 | The service worker's `integrity` check rejects a tampered engine file in all target browsers | Supply chain | **Chromium measured (M0 Part B & M1)**; Firefox/WebKit enforce Fetch `integrity` natively (Playwright `context.route` does not intercept Firefox SW fetches) |
| U16 | Repeated GPU resets do not make the browser block WebGPU for the site or disable GPU acceleration | Whether a device loss can make the AI unavailable beyond the session | M6 (read Chromium's GPU-reset handling; observe on the dev laptop) |
| U17 | The GPU-reset rate measured on the UHD 620 (FEASIBILITY §6) is typical of integrated GPUs; other GPUs and drivers may reset less or more often | How often AI users on integrated GPUs lose the model mid-question | M6 eval runs (resets per run), any second device |

---

## 9. Architecture review before implementation (2026-12-14) and resolutions (2026-12-15)

**Count correction.** The review said it found "26" inconsistencies. It actually listed
**27**: 5 high, 13 medium and 9 low. The number 27 is correct, and every item is resolved
below. The user approved the architecture subject to these corrections on 2026-12-15.

| ID | Finding (short) | Resolution | Where |
|---|---|---|---|
| H1 | The allowlist covered Hugging Face hosts that accept uploads, and "data cannot leave" was overstated | Path-scoped sources. The only wildcard is the documented `*.hf.co` (Hugging Face's CDN domain, where uploads are not accepted). Privacy claims are restated with the limits of CSP. | ADR-022, ARCHITECTURE §10.1, PRODUCT_BRIEF §4, NFR-PRIV-001/002 |
| H2 | The per-column checksum missed values moving between rows | Full-row SHA-256 over a canonical serialization, including `_dm_row_id` (the user's correction replaced the proposed sum of row hashes) | ADR-021, DATA_INTEGRITY §5.1 |
| H3 | ADR-005 claimed "verified in spike S1" before S1 ran | Status corrected and partly superseded | ADR-005 |
| H4 | Byte verification needs `blob:`; `unsafe-eval` might be needed | Measured: `fetch(blob:)` falls under `connect-src` and fails strict. Solved by the service worker + SRI without `blob:`. `unsafe-eval` is not needed (zero violations). | ADR-019, ADR-022, FEASIBILITY §3 |
| H5 | The Supported tier contradicted the hard limits | One measured set of limits | ADR-023, ARCHITECTURE §9.2 |
| M1 | "≤ 4 LLM calls" while the diagram allowed 5 | An explicit call-accounting table with one shared retry. The worst case is 4. | AGENT_DESIGN §4 |
| M2 | The `overview` playbook could exceed 6 tools | New `kpi_summary` tool and the cached `auto_insights` artifact tool. Overview uses 4 tools. | AGENT_DESIGN §8.1, §8.3 |
| M3 | `anomalies` used series spikes that no v0.1 tool provided | `outliers` gains a `series` mode. Seasonal anomalies stay in M8. | AGENT_DESIGN §8.1 |
| M4 | Overview and samples had no milestone | Basic Overview and samples in M1, KPI and quality cards in M4, Insights in M6. The theme is in M0. | ROADMAP M0, M1, M4, M6 |
| M5 | Safari was claimed but untestable | Safari is best-effort, with a Playwright WebKit job that does not block CI | NFR-COMP-001, TESTING §10 |
| M6 | Oracle comparisons relied on cross-language seeds; ETS fitting differs; no Mann–Kendall in scipy | k-means with fixed initial centroids, ETS with fixed parameters, `pymannkendall` | TESTING §3 |
| M7 | The generator could not create encrypted or macro files | `msoffcrypto-tool` for encryption. Committed XLSM and XLS files from documented sources. M0 also found that SheetJS's XLS writer drops hidden rows and formulas. | TESTING §4 |
| M8 | The privacy requirement and the CSP host lists disagreed; `localhost:*` was in v0.1 | Lists aligned. Loopback only from M11, on port 11434. | NFR-PRIV-002, ARCHITECTURE §10.1 |
| M9 | Self-hosting the model libraries was in M6 in one doc and M7 in another | M7 | OD-9, ROADMAP M7, ARCHITECTURE §11 |
| M10 | `store_rejects` verification was scheduled in both M0 and M1 | Verified in M0 (measured) | FEASIBILITY §4, DATA_INTEGRITY §3 |
| M11 | "85% tool selection" does not fit deterministic playbooks | Gate on intent accuracy (≥ 85%) and column-mapping accuracy (≥ 80%) instead | PRODUCT_BRIEF §9, AGENT_DESIGN §13, ROADMAP M7 |
| M12 | "Every prebuilt config has 4,096 context" (some have 1k or 2k) | "Every **candidate** model", read from the model record at load | AGENT_DESIGN §6, ARCHITECTURE §9.4, ADR-008 |
| M13 | Storage is origin-bound, so an address change strands data | Risk R17 and ADR-024 (fixed origin) | ARCHITECTURE §9.3 |
| L1 | The brief listed only PNG export | PNG and CSV per visual, plus print to PDF, everywhere | PRODUCT_BRIEF §6, FR-DB-006, ROADMAP |
| L2 | A3's 1280 px minimum vs the UI spec's 1024 px | A3 aligned with UI_UX §9 | PRODUCT_BRIEF A3 |
| L3 | Cross-filtering was marked S but scheduled in M10 | FR-DB-007 is now L (M10) | REQUIREMENTS |
| L4 | No method chosen for fuzzy matching or decision trees | DuckDB's built-in similarity functions. Decision tree in the M8 spike (OD-10). | ARCHITECTURE §8, FR-DQ-006 |
| L5 | Font packages missing from the stack | `@fontsource-variable/inter` and `jetbrains-mono` | ARCHITECTURE §8, UI_UX §3.3 |
| L6 | CLAUDE.md phase was stale | Updated | CLAUDE.md |
| L7 | Tests could use the installed Edge and Chrome | Local Playwright uses `channel` (as M0 did) | TESTING §10, CLAUDE.md |
| L8 | The COOP header looked like it contradicted ADR-012 | Explained: COOP without COEP is not cross-origin isolation | ADR-012, ARCHITECTURE §10.1 |
| L9 | XGrammar may not enforce every JSON Schema keyword | Measured in M0 (FEASIBILITY §6). Zod validation after decoding is mandatory. | AGENT_DESIGN §14 |

**Additional corrections from the user's approval message (2026-12-15):**

- AI is optional as a hard requirement (ADR-025).
- `datamind-analytics` is the Pages slug (ADR-024).
- M0 runs real feasibility experiments, with results recorded apart from assumptions
  (FEASIBILITY.md and §8 below).
