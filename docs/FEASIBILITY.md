# DataMind — M0 Feasibility Results

| | |
|---|---|
| Status | M0 Part A complete (2026-12-15). §9 adds the M0 Part B asset-caching measurements. |
| Scope | Measured results of the M0 spikes. **Only measurements are recorded here.** Unverified assumptions are kept separately in [DECISIONS](DECISIONS.md) §8. |
| Evidence | Raw JSON per run in `spikes/m0-feasibility/results/`. The harness is in `spikes/m0-feasibility/` (throwaway code, not the app). |

Each run's raw output, such as `results/duckdb-full-sw.json`, holds every timing, CSP report,
network host, console error and memory sample. Numbers here are copied from those files.

## 1. Environment and method

### 1.1 Device and browsers

| Item | Value |
|---|---|
| Device | HP EliteBook x360 1040 G6, Windows 11 Pro (build 26300) |
| CPU / RAM | Intel i7-8665U (4 cores / 8 threads, 15 W) / 32 GB DDR4-2667 |
| GPU | Intel UHD Graphics 620 (integrated, gen-9), shared memory |
| Browsers | Microsoft Edge 159.0.4402.55 (Chromium 159.0.8154.59), the main browser for the spikes. Google Chrome 158.0.8127.108 for the WebGPU and quota cross-checks. |
| Network | Home broadband, variable. `curl` fetched the 34.2 MB DuckDB wasm at 0.17–0.69 MB/s across 3 runs, and the brotli version (5.2 MB) in 7.2 s. Download-dependent numbers below are **network-bound**, so treat them as ranges. |

### 1.2 Harness

- **Build.** A Vite 8 multi-page build. Each experiment page records its steps in
  `window.__results`.
- **Pinned packages:**
  - `@duckdb/duckdb-wasm` 1.32.0
  - `@mlc-ai/web-llm` 0.2.89
  - SheetJS CE 0.20.3 (vendor tarball)
  - `hash-wasm` 4.13.0
  - Playwright 1.66.0
- **Server.** A local Node server serves `dist/` with the CSP under test, in **enforce** mode
  unless stated otherwise. It also serves `nosniff`, `Referrer-Policy: no-referrer` and
  `COOP: same-origin`, and collects CSP reports at `/__csp`.
- **Runner.**
  - Playwright `launchPersistentContext` with the **installed** browser (`channel`). Profiles
    live on drive D:.
  - The runner records every request host, redirect, failed request, console error and CSP
    report.
  - Memory: a PowerShell sampler walks the browser's process tree every 250 ms and records peak
    private memory (`peakTotalMB` for all processes, `peakSingleProcessMB` for the largest one).
    Runs shorter than about 1 s may have no memory sample.
- **Fixtures.** Deterministic and seeded (mulberry32), generated into
  `spikes/m0-feasibility/.data/`:
  - `retail_1m.csv` (74.9 MiB) and `retail_5m.csv` (378.9 MiB), each 12 columns
  - `orders_50k/300k/600k.xlsx`, each 12 columns
  - `structure.xlsx/.xls/_1904.xlsx`

**Policy under test (strict).** This is the same as the final policy (ARCHITECTURE §10.1),
except for the extra hosts named per run:

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';
connect-src 'self' https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@1.32.0/ https://huggingface.co/mlc-ai/ https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/;
img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self'; object-src 'none';
base-uri 'none'; form-action 'none'; frame-ancestors 'none'
```

**Not measured in M0:**

- Firefox and Safari
- a device with less RAM
- the real `pages.dev` origin (that is M0 Part B)
- text-heavy data (M1)

## 2. WebGPU availability (S2a)

| Check | Edge 159 headless | Edge 159 headed | Chrome 158 headless | Chrome 158 headed |
|---|---|---|---|---|
| `navigator.gpu` and adapter | ✓ | ✓ | ✓ | ✓ |
| Adapter | intel / gen-9, `isFallbackAdapter: false` | same | same | same |
| `shader-f16` | ✓ | ✓ | ✓ | ✓ |
| `maxBufferSize` / `maxStorageBufferBindingSize` | 2,048 MiB / 2,048 MiB − 4 B | same | same | same |
| `requestDevice` with `shader-f16` | ✓ | ✓ | ✓ | ✓ |

Further observations:

- `powerPreference` is ignored on Windows (browser console warning, crbug 369219127). The
  high-performance and low-power adapters were identical.
- `navigator.deviceMemory` reported 32 and `hardwareConcurrency` 8.

**Conclusion.** WebGPU works on this device, including headless, so q4f16 model builds are
usable.

## 3. CSP compatibility (DuckDB workers and WebLLM)

### 3.1 DuckDB engine loading under the strict policy (fresh profile per run)

| Loading mode | Policy | Result | CSP reports |
|---|---|---|---|
| `direct`: the worker fetches the wasm from the jsDelivr URL | strict | ✓ works (no integrity check) | none |
| `blob`: page fetches, SHA-256-verifies, then hands DuckDB a `blob:` URL | strict | ✗ **page hung** until the run timed out | `connect-src` ← `blob:` (from the DuckDB worker) |
| `blob` | strict + `blob:` in `connect-src` | ✓ works | none |
| `sw`: our service worker serves `/engine/duckdb-eh.wasm` after `fetch(cdn, {integrity})` | strict | ✓ **works with no policy change** | none |
| `sw` | strict + `blob:` in `connect-src` | ✓ works | none |

Findings:

- **`fetch(blob:)` inside the DuckDB worker is governed by `connect-src`, not `worker-src`.**
  `worker-src` governs only which scripts may start as workers. All our worker scripts are
  self-hosted, so `worker-src 'self'` was enough in every run.
- In `sw` mode the service worker served the wasm once, with `clientTypes: ["worker"]`. So the
  dedicated DuckDB worker's request was intercepted, and `lastError` was null.
  - On the warm run the service worker served from its cache (`fromCache: 1`), and **zero**
    requests went to jsDelivr.
- **No `'unsafe-eval'` was needed.** No `script-src` violations occurred in any DuckDB run,
  including the queries, the Parquet extension and the 5M-row suite.
- **Failures can be silent or misleading.**
  - The blocked blob load hung instead of throwing.
  - The blocked Parquet extension (§4.3) surfaced as `RuntimeError: function signature
    mismatch`.

  Production must time out every load stage.

### 3.2 Engine load timings

| Run | Service worker registration | Engine instantiate (download + compile) | DuckDB open | First query |
|---|---|---|---|---|
| `sw`, cold, fresh profile (4 runs) | 62–125 ms | **5.2 / 8.9 / 23.5 / 40.9 s** (network-bound) | 148–191 ms | 3–12 ms |
| `sw`, warm (same profile, cache hit) | — | **1.18 s** | — | — |
| `direct`, cold | — | 45.4 s | — | — |

Further observations:

- jsDelivr serves `duckdb-eh.wasm` with brotli: 34,242,586 bytes become a 5,186,702-byte
  transfer. Its SHA-256 matched the pinned value
  (`4c221bfa…d879`, SRI `sha256-TCIb+lnB…Hk=`).
- Memory peaks for a load-only run: 458 MB total and 321 MB in one process (`sw`), 338 / 196 MB
  (`direct`).

### 3.3 WebLLM

See §6.4.

## 4. DuckDB-WASM loading and querying (S1)

DuckDB v1.4.3 (duckdb-wasm 1.32.0, `eh` bundle), single-threaded, with
`crossOriginIsolated: false`.

### 4.1 Synthetic data, in memory and from OPFS Parquet

Synthetic table with 6 columns (`id`, `order_date`, `region`, `product`, `units`, `revenue`).
Queries are p50 of 5 runs.

| Query | 1M rows, in memory | 1M rows, OPFS Parquet | 5M rows, in memory | 5M rows, OPFS Parquet |
|---|---|---|---|---|
| Group by region (sum, count) | 41 ms | 103 ms | 224 ms | 267 ms |
| Monthly trend | 28 ms | 159 ms | 121 ms | 379 ms |
| Distinct products | 38 ms | 16 ms | 233 ms | 37 ms |
| Top 10 products | 42 ms | 70 ms | 207 ms | 212 ms |

| Operation | 1M rows | 5M rows |
|---|---|---|
| Generate table | 0.45 s | 1.91 s |
| `COPY … TO 'opfs://…' (FORMAT parquet, COMPRESSION zstd)` | 1.69 s | 4.30 s |
| Alternative path: COPY to DuckDB's in-memory file, then `copyFileToBuffer`, then `createWritable` | 1.21 + 0.01 + 0.03 s | 5.57 + 0.05 + 0.10 s |
| Parquet size (zstd) | 6.6 MB | 32.6 MB |
| DuckDB-reported memory (`duckdb_memory()`) | 58 MB | 279 MB |
| Round trip: `sum(revenue)` in memory vs from Parquet | equal | equal |
| Row checksum (`dm-rowsha256` prototype, 6 columns) | 3.6 s | 17.8 s |
| Row checksum of in-memory table vs Parquet file | equal | equal |

### 4.2 CSV import pipeline (the real M1 path)

The pipeline runs these steps in order:

1. Stream the file into OPFS while hashing it with SHA-256.
2. Open it with `registerFileHandle(BROWSER_FSACCESS)`.
3. `read_csv(all_varchar=true, store_rejects=true)`.
4. Count cast failures.
5. Run the typed projection with `TRY_CAST`, adding `_dm_row_id`.
6. `COPY` to OPFS Parquet.
7. Query the Parquet file.
8. Compute the row checksum over 13 columns.

| Step | `retail_1m.csv` (74.9 MiB, 1M rows) | `retail_5m.csv` (378.9 MiB, 5M rows) |
|---|---|---|
| Copy to OPFS + SHA-256 | 1.85 s | 6.12 s |
| Stage (`all_varchar`) | 2.06 s | 8.87 s |
| Count cast failures | 0.17 s | 1.05 s |
| Typed projection | 0.86 s | 6.26 s |
| Write v1 Parquet to OPFS | 2.07 s | 14.12 s |
| **Import total (steps 1–6)** | **7.0 s** | **36.4 s** |
| v1 Parquet size | 15.5 MB | 77.1 MB |
| Queries on v1 Parquet (p50 of 3) | 11–94 ms | 55–508 ms |
| Row checksum (13 columns) | 6.7 s | 33.5 s |
| DuckDB memory after typing | 142 MB | 678 MB |
| `rowid` order vs source line order | 0 mismatches | 0 mismatches |

**Peak memory for the whole suite** (synthetic 1M+5M, then both CSVs): 2,781 MB across all
processes and **2,615 MB in one process**. Wall time was 181 s, with no errors, no CSP reports,
and only same-origin and jsDelivr requests.

### 4.3 Correctness and API findings

| Topic | Finding |
|---|---|
| `store_rejects` | Works. On a ragged CSV, 3 rows were accepted and 2 rejected, with the line number and error type (`MISSING COLUMNS`, `TOO MANY COLUMNS`) and the raw line. |
| Arrow → JS types (`castBigIntToDouble: false`, `castDecimalToDouble: false`) | `BIGINT` gives `bigint` (`9007199254740993` exact). `DECIMAL(18,2)` and `DECIMAL(38,2)` give a `Uint32Array` of the **unscaled** value. `DATE` gives a `number` in epoch ms. **`TIMESTAMP` gives a `number` in epoch ms, which drops the microseconds.** `DOUBLE` gives a `number`. |
| **Parquet is an extension** | Not built in. On first use DuckDB fetched `https://extensions.duckdb.org/v1.4.3/wasm_eh/parquet.duckdb_extension.wasm`. The strict CSP blocked it (7 reports), and every Parquet statement failed with `RuntimeError: function signature mismatch`. |
| Parquet, self-hosted | The same signed file (3,045,039 bytes; 0.5 MB brotli from the source) is served from our origin. With `SET custom_extension_repository = '<origin>/duckdb-ext'`, `LOAD parquet` took **239–389 ms**. Loaded extensions: `core_functions` and `parquet`. Zero external requests. `allowUnsignedExtensions` was left at its default (`false`). |
| `opfs://` writes | `opfs: {fileHandling: 'auto'}` was **not** enough for `COPY TO 'opfs://x'` ("No OPFS access handle registered"). `db.registerOPFSFileName('opfs://x')` before the `COPY` fixed it. The file is readable from other code only after `db.dropFile()`. |

## 5. Excel ingestion performance (S3)

SheetJS CE 0.20.3 runs in a dedicated worker, with a new worker per task. The data is 12
columns of mixed types, with dates as serials in a date format.

| File | Size | Cells | 1,000-row preview (`sheetRows`) | Full parse (dense) | `sheet_to_json` (arrays) | Total | Peak memory (all / one process) |
|---|---|---|---|---|---|---|---|
| `orders_50k.xlsx` | 7.8 MB | 0.6M | 0.89 s | 3.09 s | 0.09 s | **3.3 s** | — (run too short to sample) |
| `orders_300k.xlsx` | 47.1 MB | 3.6M | 5.17 s | 17.67 s | 0.44 s | **18.6 s** | 833 / 686 MB |
| `orders_600k.xlsx` | 94.1 MB | 7.2M | 10.35 s | 40.91 s | 0.98 s | **42.8 s** | 1,409 / 1,276 MB |

- **A preview is not cheap.** `sheetRows: 1000` limits the output, but the sheet XML is still
  unzipped and scanned. That took 10.4 s for the 94 MB file.
- Parse time and memory scale roughly linearly with the cell count: about 5.7 s and about 175 MB
  of peak process memory per million cells.

**Structure fixtures.** These have 2 sheets, merges A1:I1, A2:B2, C2:F2, G2:H2 and C7:C8,
hidden row 6, hidden column I, three number formats, a formula with a cached value, and a
formula without one.

| Feature | `.xlsx` | `.xlsx` (1904 system) | `.xls` (BIFF8) |
|---|---|---|---|
| Merges (`!merges`) | ✓ all 5 | ✓ | ✓ |
| Only the top-left cell of a merge has a value | ✓ | ✓ | ✓ |
| Hidden column I | ✓ | ✓ | ✓ |
| Hidden row 6 | ✓ | ✓ | ✗ *(absent from the file: SheetJS's BIFF8 **writer** dropped it)* |
| Number formats (`z`) and formatted text (`w`): `dd/mm/yyyy`, `"€"#,##0.00`, `0.0%` | ✓ | ✓ | ✓ |
| `date1904` flag | `false` | **`true`**: serial 45658 renders as 02/01/2029, which is the correct +1,462-day shift | `false` |
| Formula with a cached value | `v: 53.97`, `f: "D4*E4*(1-F4)"` | ✓ | value ✓, formula text ✗ (writer) |
| Formula without a cached value | `t: "e"` with `f` and no value | ✓ | `t: "z"` stub (writer) |
| VBA | `hasVBA: false` (no macro fixture yet) | — | — |

**Conclusion.** The reader handles every structure feature in `.xlsx`. The gaps in the `.xls`
column come from SheetJS's **writer**, so legacy-XLS reading needs an Excel- or
LibreOffice-authored fixture (TESTING §4). Macro-enabled files are not yet tested.

## 6. WebLLM model loading and inference (S2b)

### 6.1 Method

- WebLLM 0.2.89 in a module worker (`WebWorkerMLCEngineHandler`, as planned for the product).
  Edge 159, **headless** (it reaches the real GPU, §2), persistent profile on D: so cold and warm
  loads can be told apart.
- Quantization from the adapter: `shader-f16` is supported, so every run used `q4f16_1`.
- Strict CSP in **enforce** mode, plus `https://*.hf.co` (§6.4).
- Requests: temperature 0, seed 7, `stream: false`, and `extra_body.enable_thinking: false` for
  Qwen3-family models. Timings come from WebLLM's own usage stats (`prefill_tokens_per_s`,
  `decode_tokens_per_s`, `time_to_first_token_s`, `grammar_init_s`).
- Suite per model:
  1. warm-up and a 128-token decode benchmark
  2. grammar compile micro-benchmarks (tiny prompt, 4 output tokens)
  3. **Interpret:** 10 questions about a retail catalog (12 columns), grammar-constrained JSON
     with dataset enums, scored against gold labels (intent, measures, dimensions, scope)
  4. **Narrate:** 2 answers from a 6-fact table, grammar-constrained, numbers checked against
     the facts
  5. a 2,134-token prefill benchmark
- Candidates: Qwen3.5-0.8B, Qwen3-1.7B and Qwen3.5-2B. Qwen3.5-4B was to be tried only if 2B
  was acceptable.

| Run | Model | Result file | What happened |
|---|---|---|---|
| Discovery | 0.8B | `webllm-Qwen3.5-0.8B-load-discovery.json` | Load only, CSP in report-only mode to find the hosts |
| 1 | 0.8B | `…-full-run1-parsebug.json` | **Complete, 27 calls in 14.5 min, no device loss.** Grammar schemas had length/count keywords. JSON parsing failed because of the think prefix (§6.5); the stored outputs are prefixes of ~400 characters, which hold the scored fields. |
| 2 | 0.8B | `…-full-run2-contaminated.json` | Invalid: a tab from an interrupted run was restored, so two models shared the GPU. Device lost. |
| 3 | 0.8B | `…-full-run3-devicelost.json` | Device lost in the 1st Interpret call |
| 4 | 0.8B | `…-full-run4-devicelost.json` | Device lost in the 2nd Interpret call. One scored answer. |
| 5 | 0.8B | `webllm-Qwen3.5-0.8B-full.json` | Device lost in the 1st Interpret call; in-page reload failed |
| 6 | 1.7B | `webllm-Qwen3-1.7B-full.json` | Device lost in the 1st Interpret call; in-page reload failed |
| 7 | 2B | `webllm-Qwen3.5-2B-full.json` | Cold download, then device lost in the decode benchmark; in-page reload failed |

### 6.2 Load, download and memory

| Model (q4f16) | VRAM (WebLLM record) | `low_resource` | Cold load (download) | Warm load | Peak memory, all / one process |
|---|---|---|---|---|---|
| Qwen3.5-0.8B | 1,629 MB | true | 119.9 s (~0.45 GB, ~3.9 MB/s) | 3.2–5.7 s (5 runs) | 3.05–3.37 GB / 1.75–1.94 GB |
| Qwen3-1.7B | 2,037 MB | true | not measured cleanly | 4.0 s | 2.90 GB / 2.09 GB |
| Qwen3.5-2B | 2,245 MB | false | 261.9 s (~1.08 GB, ~4.1 MB/s) | — | 3.07 GB / 2.38 GB |

All prebuilt records set `context_window_size` to 4,096. Downloads are network-bound (§1.1).

### 6.3 Speed

| Measurement | Qwen3.5-0.8B | Qwen3-1.7B | Qwen3.5-2B |
|---|---|---|---|
| Decode | 5.0–6.3 tok/s | 4.1 tok/s (1 run) | not measured (device lost) |
| Prefill, short prompts (26–35 tokens) | 10–18 tok/s | 9–11 tok/s | 3.4 tok/s (first call only) |
| Prefill, Interpret prompt (584–590 tokens) | 13.5–26.3 tok/s | — | — |
| Prefill, 2,134-token prompt | 19.3–22.1 tok/s, **TTFT 96.7–110.6 s** | — | — |
| First call after the first-ever load (kernel compile) | TTFT 39.8 s | — | TTFT 7.7 s |
| **Interpret call, end to end** | **39.6–61.7 s** (run 1, 10 calls; 42.4 s mean without the first, which included a 43 s grammar compile). 46.9 s in run 4. | — | — |
| **Narrate call, end to end** | 82.8 s (390 output tokens); 182.9 s with a 92.8 s grammar compile | — | — |

**Reading.** On this GPU one free-text question (Interpret plus Narrate) takes about **2 minutes
with the smallest model**. Both directions cost seconds per token. An Interpret call spends
22–25 s on its 585-token prompt before the first output token, then about 20 s on ~110 output
tokens. Narrate is dominated by output (390 tokens, about 68 s). Qwen3-1.7B was slower per token
in both prefill and decode.

### 6.4 CSP and network hosts

- **Report-only discovery** (0.8B cold load) found 12 violations, for three hosts beyond the
  strict policy's paths:
  - `huggingface.co` redirects weight downloads to `us.aws.cdn.hf.co`, and to
    `huggingface.co/api/resolve-cache/…` (outside the `/mlc-ai/` path)
  - CSP ignores the path after a redirect, so the redirect target must be allowed by host
- **Enforced** with `https://*.hf.co` added: **0 CSP reports** in every run, including the full
  cold download of Qwen3.5-2B (36 requests to `huggingface.co`, 32 to `us.aws.cdn.hf.co`, 1 to
  `raw.githubusercontent.com`).
- No `'unsafe-eval'`, no `blob:`: WebLLM, its worker, the model library wasm and XGrammar run
  under `script-src 'self' 'wasm-unsafe-eval'` and `worker-src 'self'`.
- Only `us.aws.cdn.hf.co` was observed. Other regions' hosts are assumed to be under `*.hf.co`
  (DECISIONS U1).

### 6.5 Constrained JSON: grammar compile cost and the think prefix

**Grammar compile time** (`grammar_init_s`, first use of each schema; the same schema is then
cached, 0.00–0.03 s):

| Schema | With length/count keywords | Without them |
|---|---|---|
| `{answer: enum}` (trivial) | — | 0.51–1.11 s |
| Interpret (enums for 4 measures, 4 dimensions, 53 values) | **43.2 s** | 0.64–1.51 s |
| Narrate (claims with fact-id enums) | **92.8 s** | 0.45–0.73 s |

The keywords are `maxLength`, `minLength`, `maxItems` and `minItems`. Removing them cuts compile
time by 29–45× (Interpret) and 127–163× (Narrate) for the same model (0.8B) on this CPU. Without them the grammar no longer bounds array sizes: in run 4 the
0.8B model returned six dimensions, with `product` three times. Post-decode validation (Zod) is
therefore required, and it will catch such output (AGENT_DESIGN §6).

**Think prefix.** Every Qwen3.5 output (12 of 12 in run 1, 1 of 1 in run 4) began with
`<think>\n\n</think>\n\n` despite `enable_thinking: false`. The JSON follows it and is valid
after one leading block is stripped.

### 6.6 Interpretation and narration quality

**Qwen3.5-0.8B, 10 questions** (run 1, scored from the stored outputs):

| Metric | Result |
|---|---|
| Scope | **0/10**: every answer was `about_dataset`, including the out-of-scope weather question and the unanswerable profit-margin question |
| Intent | **4/8** |
| Column mapping (measures and dimensions both correct) | **1/7** |
| Dimensions | `[region, channel]` in all 10 answers, whatever the question |

Run 4's single answer had the same scope error. Narration (run 1, 2 answers) copied fact lines
verbatim as claims, and the first claim cited facts F2–F4 for a sentence quoting F1.

**Qwen3-1.7B and Qwen3.5-2B: not measured.** The GPU device was lost before the first Interpret
call completed (§6.7). Ten questions is a small sample. The 0.8B result is clear even so: far
below the tier gate of 85% intent and 80% column-mapping accuracy (ROADMAP M7).

### 6.7 Stability: GPU driver resets

The runs repeatedly lost the WebGPU device. The console showed "Device was lost", and the
harness's hook on `GPUDevice.lost` recorded:

```
reason=unknown message=ID3D12Device::GetDeviceRemovedReason failed with DXGI_ERROR_DEVICE_HUNG (0x887A0006)
```

The Windows Application log has a matching **LiveKernelEvent 141** for each run:
`LKD_0x141_Tdr:6_IMAGE_igdkmd64.sys_GEN9CFL_DXCOMPUTE_BBHANG`. This is a GPU **timeout detection
and recovery (TDR)**: a compute batch ran past the Windows watchdog limit, and Windows reset the
Intel driver (31.0.101.2135, 2025-06-03).

| Observation | Value |
|---|---|
| GPU resets | 6, one in each of runs 2–7 (00:47–01:11 local) |
| Runs before the first reset | Discovery and run 1: 27 inference calls in 14.5 min, no reset |
| Calls completed before the reset, runs 3–7 | 6, 6, 5, 5 and 1 |
| Prompt at the time of the reset | 585-token Interpret prompts (runs 3–6); a 35-token decode prompt (run 7). An identical 585-token call had succeeded just before in run 4. |
| In-page recovery (`engine.reload()` after 20 s) | **Failed 3 of 3**: `requestDevice` failed with `DXGI_ERROR_DEVICE_REMOVED` (0x887A0005) |
| New browser launch after a reset | Model loaded normally every time (runs 3–7) |
| Cross-check | WebLLM's own message: "Device was lost. This can happen due to insufficient memory or other GPU constraints." Memory was not short: 32 GB RAM, peak below 3.4 GB. |

**Reading.** Measured: on this device and driver, WebLLM inference can hang the GPU, and once
the device is lost, the page cannot get it back without a reload. Not established: the cause of
the hang. Two explanations fit the data and neither was tested: a driver state degraded by the
first reset, which a reboot might clear, or heat from back-to-back runs. Each reset briefly
resets the display for the whole machine, so testing was stopped after run 7.

### 6.8 Conclusions for WebLLM

| Question | Answer from M0 |
|---|---|
| Does WebLLM load and run under the strict CSP? | **Yes.** No `'unsafe-eval'`, no `blob:`; `*.hf.co` is required (ADR-022). |
| Does grammar-constrained JSON work? | **Yes, with two provider rules:** no length/count keywords in grammar schemas, and strip one leading think block. |
| Is it fast enough on the development laptop? | **No for interactive use:** about 40–60 s per Interpret call and about 2 min per question with the smallest model. |
| Is it stable on the development laptop? | **No:** 6 GPU resets in 6 runs after the first reset, and no in-page recovery. |
| Is the smallest model accurate enough? | **No:** scope 0/10, intent 4/8, column mapping 1/7. |
| Are larger models accurate enough? | **Unknown.** Not measured because of the resets. Needs a stable device (DECISIONS U11). |

The design consequence is in ADR-018: deterministic features and Guided Ask carry the product,
and the model is an opt-in addition.

## 7. Browser storage and persistence (S4)

Edge 159, fresh profile on D:, same origin (`http://localhost:4173`).

| Check | Result |
|---|---|
| API support | OPFS ✓, `storage.persist` ✓, Web Locks ✓, `FileSystemHandle.move` ✓, `createSyncAccessHandle` in a worker ✓, BroadcastChannel ✓, secure context ✓ |
| `persist()` on a fresh profile | **`false`.** It returned in 0.5 ms with no prompt, and stayed `false` after a restart. |
| `estimate().quota` | **10.00 GiB with 0 used, 10.25 with 256 MB used, 10.5 with 512 MB used.** That is always `usage + 10 GiB`. Every combination gave the same: Edge and Chrome, headless and headed, profile on D: (58.7 GB free) or C: (10.7 GB free). This is Chromium's static quota, a fingerprinting mitigation since Chrome 133, so the real quota is not observable. |
| OPFS, main thread (`createWritable`), 256 MB | write 0.73 s (352 MB/s), read 0.42 s (610 MB/s) |
| OPFS, worker (`createSyncAccessHandle`), 256 MB | write 0.29 s (**893 MB/s**), read 0.09 s (**2,726 MB/s**) |
| `move()` | ✓ (file content intact after the move) |
| Web Locks single writer | Tab 1 held `datamind-writer`. Tab 2's `request(…, {ifAvailable: true})` returned **not acquired**, and `locks.query()` listed the holder. |
| Survives a browser restart | ✓ The OPFS marker file and IndexedDB marker record matched after a full close and relaunch. |
| Usage reporting | `usageDetails` broke usage down into `fileSystem` and `indexedDB` |

**Conclusion.** Storage works as designed. Persistence cannot be assumed, and quota cannot be
read, so the UI must not show `estimate().quota` as capacity, and export prompts matter.

## 8. Summary: go/no-go

| Area | Verdict | Design changes caused by M0 |
|---|---|---|
| DuckDB-WASM loading and querying | **Go** | Service worker + SRI loading (ADR-019). Self-hosted parquet extension (ADR-020). `registerOPFSFileName` before `COPY`. Timestamps formatted in SQL. |
| CSP | **Go**, with no `'unsafe-eval'` and no `blob:` | Final policy (ADR-022), with `*.hf.co` the one documented wildcard |
| Dataset size | **Go**, within limits | Single measured limits (ADR-023) |
| Excel | **Go**, within limits | XLSX limits of 8M cells and 100 MB. Previews show progress. A real-authored `.xls` fixture. |
| Storage | **Go** | Honest persistence messaging. No quota display. `QuotaExceededError` handling. |
| WebGPU | **Go** | — |
| WebLLM loading, CSP, constrained JSON | **Go** | `*.hf.co` in the CSP. Grammar schemas without length/count keywords, validated with Zod after decoding. Think-prefix stripping. |
| WebLLM speed, stability and accuracy on the development laptop (Intel UHD 620) | **No-go for interactive use** | 40–60 s per Interpret call, 6 GPU resets in 6 runs, 0.8B accuracy far below the gate. Guided Ask is the default and AI is opt-in (ADR-018). Larger models are unmeasured. |

## 9. Asset caching on Cloudflare Pages (M0 Part B, OD-14)

Measured on 2026-12-15 on the dev laptop (§1.1) with Edge 159, against real Pages preview
deployments. Two builds of the same app code stayed live side by side:

- `529d272a.datamind-analytics.pages.dev`: with the old `/assets/*` rule
  (`public, max-age=31536000, immutable`)
- `8a4f9969.datamind-analytics.pages.dev`: without it, which is the Pages default

A third deployment, `d5fc2f43`, from the throwaway branch `exp/assets-404`, adds only
`public/assets/404.html`. Scripts: Playwright with CDP network events (`Network.*ExtraInfo` for the
status on the wire). `curl` was used for headers.

### 9.1 Headers after removing the rule

| Request | Status | `Cache-Control` | Notes |
|---|---|---|---|
| `/`, `/library`, hashed JS, CSS, fonts, the parquet extension | 200 | `public, max-age=0, must-revalidate` | Weak `ETag`, brotli. All carry the full §10.1 security headers. |
| The same hashed JS with `If-None-Match` | **304** | n/a | No body, 117 ms (`curl`) |
| `/sw.js` | 200 | `no-cache` | Unchanged |
| A missing `/assets/…` file | 200, `index.html` | `public, max-age=0, must-revalidate` | Before the change this response carried `max-age=31536000, immutable`. Now the browser revalidates it, so a chunk that returns in a later deploy is fetched correctly. |

### 9.2 Return-visit load: one-year rule against the Pages default

Each run used a fresh browser context. A cold visit filled the caches, then a second visit in a new
tab of the same context was measured from `goto` to the navigation being visible ("shell") and to
the engine status reading ready. Runs alternated between the two deployments, 14 runs each, in two
batches.

| | One-year `immutable` rule | Pages default (revalidate) |
|---|---|---|
| Requests to our origin on a return visit | 4 (`/`, `theme-init.js`, the favicon twice); 8 assets from disk cache | 11; the 8 hashed assets are revalidated |
| Shell visible, median (range) | **240 ms** (218–296) | **247 ms** (229–266) |
| Engine ready, median (range) | **2,119 ms** (2,050–2,718) | **2,134 ms** (2,095–3,117) |
| Engine-ready runs over 2.5 s | 4 of 14 | 5 of 14 |

- **What a revalidation costs.** The browser sent `If-None-Match` for each of the 8 assets, and Pages
  answered **304** on the wire. Each response was about 0.87 KB of headers, about 7 KB per visit in
  total. Each took 25–32 ms, and they ran in parallel within each dependency level. CDP's
  `responseReceived` reports these as status 200, because it shows the cached response that was
  served; the 304 is visible only in `responseReceivedExtraInfo`.
- **Result.** The differences (+7 ms shell, +15 ms engine ready, medians) are within run-to-run
  noise. Engine-ready times are bimodal, about 2.1 s or about 2.6 s, under both policies, so that
  spread comes from engine start-up, not from caching. The estimate in OD-14 (100–200 ms) was too
  pessimistic.

### 9.3 Returning 404 for missing assets without breaking SPA routing

Pages serves the nearest `404.html` going up the directory tree, and uses the SPA fallback only when
none is found and there is no top-level `404.html`. Measured on `d5fc2f43`:

| Request | Result |
|---|---|
| `/assets/index-doesnotexist.js`, `/assets/sub/dir/missing.js`, `/assets/` | **404** with `assets/404.html`, `Cache-Control: no-store` (set by Pages), full security headers |
| `/library`, `/dashboards/x/y`, `/`, `/assets` (no trailing slash) | 200 `index.html` (SPA fallback unchanged) |
| `/nope.js`, `/duckdb-ext/v9/missing.wasm` (outside `/assets/`) | 200 `index.html` (SPA fallback, as before) |
| `/assets/404.html` | 308 to `/assets/404` (Pages "pretty URLs"), which shows the same page with 200 |

- The smoke suite passed 8 of 8 against `d5fc2f43` with zero CSP violations (cold 7.2 s, warm
  2.2 s; one run each).
- The build produced the same asset names as `8a4f9969`. Two separate Pages builds of the same
  sources, differing only in that HTML file, gave identical hashes.

### 9.4 Side finding: documentation edits change the CSS

The CSS of `8a4f9969` differs from `529d272a` by a single rule, `.shadow`. The only changes
between the two builds were Markdown documentation and `_headers`. Tailwind CSS v4 detects class
names automatically across the repository, so it picked up the word "shadow" from the new UI spec
text. Every JS chunk name changed as well, and their contents differ only in the chunk names they
reference. As a result, a documentation-only commit produces new asset URLs for the whole app
(OD-16).

### 9.5 Adopted on PR #1 (OD-15 and OD-16)

Measured on 2026-12-15 after both changes were committed: OD-15 in `09eb46c`, OD-16 in `07f227d`.

**OD-15 on the Pages preview `828509f6.datamind-analytics.pages.dev`** (`curl` and the smoke suite):

| Request | Result |
|---|---|
| `/assets/index-doesnotexist.js`, `/assets/sub/dir/missing.css` | **404**, `text/html`, `Cache-Control: no-store`, the CSP and every other `_headers` value |
| `/`, `/library`, `/library/some/deep/path` | 200 with `index.html` (SPA fallback) |
| `/sw.js` | 200, `no-cache` |

- The smoke suite passed 9 of 9 on the preview, including the new OD-15 test (cold 7.0 s, warm
  2.5 s, one run), and 9 of 9 locally against `scripts/serve-dist.ts`, which now applies the
  same rule.
- The new test detects a regression: with `dist/assets/404.html` removed, it fails with
  "expected 404, received 200".

**OD-16, measured from a clean install** (`npm ci`, 225 packages, on the dev laptop). A probe edit
added Tailwind-like words (`skew-y-3`, `bg-lime-300`, `shadow-2xl`, `grid-cols-7` and others) to
`docs/UI_UX_SPEC.md`, and after the change also to `README.md`. The edit was reverted after each
build.

| | Before (`09eb46c`) | After (`07f227d`) |
|---|---|---|
| `dist/` files changed by the docs-only edit | **13 of 23** (the CSS, every JS chunk, `index.html`) | **0 of 23** (every SHA-256 identical) |
| CSS size | 37,364 bytes | 34,800 bytes |

- The change removed 16 class selectors and added none: `.collapse .visible .fixed .static
  .contents .hidden .table .resize .rounded .ordinal .shadow .ring .filter .transition .ease-out
  .paused`. None appears as a standalone class token in `src/` or `index.html`, so docs and other
  repository files alone had produced them.
- **Confirmed on Cloudflare.** The docs-only commit `5bb70f7` deployed as `f89c6140` with every
  served file identical to the `07f227d` deployment (`828509f6`). All 23 responses had the same
  status and SHA-256: `index.html`, every JS chunk, the CSS, both fonts, the DuckDB worker,
  `sw.js`, `theme-init.js`, the favicon, the 404 page and the parquet extension.
- Builds are reproducible on one platform, but not byte-identical across platforms. The Windows
  build and Cloudflare's Linux build of `07f227d` have the same class selectors. Their colour
  fallbacks generated from the `oklch` tokens differ in the last decimal places (for example
  `lab(40.4251% 10.4691 -56.2597)` against `10.469`). So their asset names differ, while the
  rendering does not.

## 10. M1 ingestion, memory, and cross-browser measurements (2026-12-26)

### 10.1 Real-browser ingestion benchmarks (`scripts/bench/m1-bench.ts`)

Measured on headless Edge 159 against the production `dist/` build served with enforced
`public/_headers` (`scripts/serve-dist.ts --report-csp`), persistent profile on `D:`, local
`node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm` fulfilled via `context.route` through the
Service Worker (verifying genuine SHA-256 SRI and `engine-v1` caching; raw file:
[`tests/bench/results/2026-12-26-m1.json`](../tests/bench/results/2026-12-26-m1.json)):

| Target | Size | Tier (confirm?) | Time to preview | Import to v1 | Total E2E | Footer size | Main JS heap | CSP violations |
|---|---|---|---|---|---|---|---|---|
| `csv_100k_x_20` (NFR-PERF-003) | 13.85 MB | `comfortable` (no) | 855 ms | 7,347 ms | 8,202 ms | 14.1 MB | 56.1 MiB | 0 |
| `csv_retail_1m` (1M × 12) | 78.58 MB | `comfortable` (no) | 1,859 ms | 34,164 ms | 36,023 ms | 95.4 MB | 29.9 MiB | 0 |
| `csv_text_heavy_1m_u5` (**U5**) | 145.58 MB | `large` (yes) | 3,910 ms | 16,386 ms | 20,296 ms | 155.8 MB | 69.7 MiB | 0 |
| `xlsx_orders_50k` (600k cells) | 8.15 MB | `comfortable` (no) | 3,875 ms | 7,572 ms | 11,447 ms | 9.1 MB | 31.3 MiB | 0 |
| `xlsx_orders_300k` (3.6M cells) | 49.36 MB | `large` (yes) | 20,645 ms | 32,709 ms | 53,354 ms | 51.2 MB | 12.9 MiB | 0 |
| `csv_retail_5m` (5M × 12, 60M cells) | 397.35 MB | `large` (yes) | 12,592 ms | 182,950 ms | 195,542 ms | 481.3 MB | 138.4 MiB | 0 |

**Engineering findings resolved during browser benchmarking:**

- **Boundary row counting near limits (`src/engine/ingest/detect.ts`):** First-chunk sample
  extrapolation (`64 KiB`–`256 KiB`) overestimated `retail_1m.csv` above `1M` and `retail_5m.csv` at
  `5,240,805 > 5,000,000` (`OVER_LIMIT`). Adding `countExactCsvDataRows` (quote-aware stream scan)
  when the full staged `Blob` is present and near thresholds (`>= 750k` rows, `>= 45M` cells, or
  `>= 50 MB`) classifies `retail_1m.csv` accurately as `comfortable` and accepts `retail_5m.csv`
  (`5,000,000` data rows) as `large`, while still rejecting `csv_over_5m_rows.csv` (`OVER_LIMIT`).
- **32-bit DuckDB-WASM `3.1 GiB` OOM on `5M × 12` CSV (`sql-compiler.ts`, `pipeline.ts`):**
  Running `row_number() OVER (ORDER BY _dm_file_row ASC)` plus `ORDER BY _dm_file_row ASC` while
  retaining `stg_raw` and `stg_projected` through ZSTD `COPY` and `dm-rowsha256-v1` hashing hit
  `3.1 GiB/3.1 GiB used`. Projecting directly from `_dm_file_row` (contiguous `1..N` from `stg_raw`)
  and dropping `stg_raw`/`stg_rejects` before `COPY` and `stg_projected`/`stg_sidecar` before
  checksum computation completed `5,000,000 × 12` cleanly without lowering `DATASET_LIMITS`.
- **OPFS handle serialization (`src/engine/ingest/duckdb-types.ts`, `query.ts`,
  `DeleteDatasetDialog.tsx`):** Deleting a large dataset immediately while `VirtualizedDataGrid` had
  an active `read_parquet('opfs://...')` query raised `NoModificationAllowedError` during
  `removeEntry`. Serializing DuckDB OPFS operations with `runWithDuckDbLock` and invoking
  `dropFile()` / `flushFiles()` before `deleteDatasetWithGc` eliminated the race across all runs.
- **SQL alias shadowing (`src/engine/ingest/query.ts`):** `ORDER BY _dm_row_id ASC` resolved to the
  `CAST(_dm_row_id AS VARCHAR)` output alias (`1, 10, 11, ...`). Qualifying `_dm_src._dm_row_id`
  restored numeric row order.

### 10.2 Wide-column Node DuckDB-WASM 1.4.3 measurements

Measured in Node `@duckdb/duckdb-wasm@1.32.0` (200-column projection slices with explicit
`_dm_row_id` inner joins and NULL-prefiltered sidecar extraction):

| Case | Execution time | DuckDB memory peak | Planted cast failures |
|---|---|---|---|
| `fixture_wide_500x1` (`wide_500_cols.csv`) | 1,397 ms | 27.47 MiB | 0 |
| `synthetic_boundary_201x1000_planted` | 1,598 ms | 16.44 MiB | 2 |
| `synthetic_wide_500x1000_planted` | 3,280 ms | 38.33 MiB | 3 |
| `fixture_hostile_5000x1` (`hostile_wide_5000_cols.csv`) | 10,956 ms | 278.82 MiB | — |
| `synthetic_wide_5000x100_planted` | 12,378 ms | 377.36 MiB | 3 |

### 10.3 Cross-browser Firefox checks (`U3`, `U10`, `U14`)

Playwright Firefox (`firefox-1586`, `162.0`) passed all M1 interactive suites (`import.spec.ts` CSV +
sidecar + verify/replay + multi-sheet Excel source GC, `samples.spec.ts` synthetic Overview v1 +
`axe-core`, `shell.spec.ts` responsive/keyboard/light/dark) and 7 of 9 smoke checks (including
cold/warm engine readiness `18.2 s` / `2.4 s`, WebGPU-unavailable mode, CDN-direct SW-off fallback
**U10**, and zero local CSP report collector entries). Two Chromium-only checks in `smoke.spec.ts`
are skipped on non-Chromium browsers because Playwright's Firefox protocol neither supports
`newCDPSession` (`Page.reload({ ignoreCache })`) nor routes Service Worker background `fetch()` calls
through `context.on('request')` / `context.route()`.

## 11. M2 Dataset Quality Profiling Benchmarks (2026-12-29)

Measured on headless Edge against the production `dist/` build served with enforced
`public/_headers` (`scripts/serve-dist.ts --report-csp`), persistent profile on `D:`, local
`node_modules/@duckdb/duckdb-wasm/dist/duckdb-eh.wasm` fulfilled through the Service Worker via
`context.route` (verifying SRI and `engine-v1` caching; raw file:
`tests/bench/results/2026-12-29-m2.json`, script: [`scripts/bench/m2-bench.ts`](../scripts/bench/m2-bench.ts)):

| Target | Size | Profiling Mode & Sampling | Import Time | Profile Wall Time | Main JS Heap | Exact Duplicate Check | CSP Violations |
|---|---|---|---|---|---|---|---|
| `csv_100k_x_20` (100k × 20) | 13.85 MB | Exact full scan across all 100,000 rows | 13,462 ms | **10,244 ms** | 15.8 MiB | Exact (0 groups) | 0 |
| `csv_text_heavy_1m` (1M text-heavy) | 145.58 MB | Exact full scan across all 1,000,000 rows | 17,129 ms | **35,108 ms** | 11.2 MiB | Exact (0 groups) | 0 |
| `csv_retail_5m_x_12` (5M × 12, 60M cells) | 397.35 MB | Exact linear counts/ranges over 5,000,000 rows; deterministic stride sample of 100,000 rows (`(_dm_row_id - 1) % 50 = 0`) for quantiles/histograms/outliers/text patterns; HLL approximate distinct | 151,402 ms | **56,540 ms** | 11.7 MiB | Exact hash-prefiltered + equality-verified (0 groups) | 0 |

**Observations:**

- Main-thread JS heap remained under `16 MiB` across all three benchmarks because all aggregation,
  quantile, duplicate, and text-pattern queries execute inside DuckDB-WASM over OPFS Parquet with
  column queries batched at `<= 25` columns per statement.
- The two-phase hash prefilter + full-column equality verification exact duplicate scan completed
  on `5,000,000 × 12` rows without tripping the WebAssembly memory guard or raising any page errors.

