# DataMind

DataMind is a browser-based data analyst that is being built in the open. You open a web page,
drop in a CSV or Excel file, and work through these steps:

- review and validate the import
- read a data quality report
- clean the data with reversible, audited steps
- run deterministic statistics
- build dashboards
- ask questions and get answers that cite the computations behind them

Files are processed on your device, in the browser, and are not uploaded. The app is a static
site with no backend and no paid services.

## Status

**Active development: Milestone M1 merged on `main`; Milestone M2 (Dataset Quality Profiling) implemented on `feat/m2-data-quality`.**

| Stage | State |
|---|---|
| Architecture and requirements | Approved ([docs/](docs/)) |
| M0 Part A: feasibility spikes on real hardware | Done ([FEASIBILITY.md](docs/FEASIBILITY.md)) |
| M0 Part B: repository, app shell, engine loader, CI, deployment | Done (live at <https://datamind-analytics.pages.dev>) |
| M1: Universal CSV and Excel ingestion, Data Library, Overview v1 | Done (merged to `main` via PR #3) |
| M2: Dataset Quality Profiling, reference oracle, Quality tab & exports | Implemented on `feat/m2-data-quality` ([M2_PROFILING.md](docs/M2_PROFILING.md)) |
| M3–M7: Cleaning, Explorer, Dashboards, AI Advisor, Reports | Planned ([ROADMAP.md](docs/ROADMAP.md)) |

## Design

This is the approved design. Most of it is not built yet.

- **Analysis engine:** [DuckDB-WASM](https://github.com/duckdb/duckdb-wasm) runs in a web worker.
  Every number comes from this engine or from typed statistics code, never from a language
  model.
- **Storage:** original files and dataset versions are kept in the browser (OPFS and
  IndexedDB). Originals are never modified, and versions are append-only.
- **AI is optional.**
  - The planned default way to ask questions is **Guided Ask**, a structured form that needs no
    model.
  - Free-text questions will use a small model running on your GPU through
    [WebLLM](https://github.com/mlc-ai/web-llm). This mode is opt-in and labelled Experimental.
  - The model never runs code. It can only select read-only, schema-checked tools.
- **Network:** a strict Content Security Policy allows the app's own origin, plus the pinned
  engine and model download hosts (listed in [ARCHITECTURE.md §10.1](docs/ARCHITECTURE.md)).
  There is no telemetry.

## What the feasibility spikes found

The spikes measured the design on a low-end Windows laptop (Intel UHD 620). Engine loading,
Excel parsing, browser storage and the strict CSP all worked.

On-device AI on that GPU was too slow and unstable for interactive use:

- 40–60 s to interpret one question
- repeated GPU driver resets

That result is why Guided Ask is the default. The numbers are in
[FEASIBILITY.md](docs/FEASIBILITY.md), and the raw results are in
[spikes/m0-feasibility/results/](spikes/m0-feasibility/results/).

## Repository layout

| Path | Contents |
|---|---|
| [src/](src/) | The app: shell and routes, the framework-free engine (`src/engine/`), and UI components |
| [public/](public/) | Security headers (`_headers`) and the service worker that loads the engine |
| [scripts/](scripts/) | Build and test tooling: extension vendoring with a hash check, the dist size check, and a local server that applies `_headers` |
| [tests/](tests/) | Unit tests and the Playwright smoke test |
| [docs/](docs/) | Product brief, requirements, architecture, data integrity, agent design, UI spec, roadmap, testing strategy, decisions |
| [spikes/m0-feasibility/](spikes/m0-feasibility/) | Throwaway experiment harness and raw results from M0. This is not app code. |

## Development

Requires Node 24.

```sh
npm ci
npm run dev          # development server (no CSP; check CSP behaviour on the build)
npm run build        # production build in dist/
npm test             # unit and DuckDB/fixture tests (run from PowerShell on Windows)
npm run test:browser # browser integration tests (storage/OPFS and real ingest pipeline)
npm run e2e          # Playwright Chromium + Firefox suite with enforced _headers CSP
                     # (Chromium defaults to Edge locally; DM_BROWSER_CHANNEL=chrome uses Chrome;
                     #  DM_ENABLE_WEBKIT=1 includes WebKit; DM_BASE_URL=<url> tests a deployment)
npm run bench        # real-browser M1 ingestion & memory benchmarks into tests/bench/results/
npm run bench:m2     # real-browser M2 quality profiling benchmarks (100k, 1M, 5M) into tests/bench/results/
```

## License

[MIT](LICENSE). Third-party components keep their own licenses.
