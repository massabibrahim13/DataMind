# DataMind: project instructions

DataMind is a browser-based AI data analyst. Users import CSV or Excel files and get validated
imports, quality reports, reversible cleaning, deterministic analytics, dashboards, and an
evidence-backed advisor. It is a static app on Cloudflare Pages
(`https://datamind-analytics.pages.dev`). All data processing and the optional AI model
(WebLLM on WebGPU) run in the user's browser.

**Current phase:** the architecture is approved with corrections (2026-12-15). M0 Part A, the
feasibility spikes, is done: see `docs/FEASIBILITY.md` and `spikes/m0-feasibility/`. M0 Part B,
the foundations, is done: every M0 exit criterion was verified on production on 2026-12-16
(`docs/ROADMAP.md`). Next: the design review of the existing shell against `docs/UI_UX_SPEC.md`
§11, reported to the user before any change. Then M1, after the user approves its plan.

## Hard constraints (never violate)

1. **No backend and no cost.**
   - Static SPA only: no servers, no Pages Functions or Workers, no paid APIs or services.
   - Any change that adds a cost or a runtime service needs explicit user approval.
2. **The app never sends dataset content over the network.**
   - Network access is limited to the CSP `connect-src` allowlist in `public/_headers`
     (`docs/ARCHITECTURE.md` §10.1).
   - No telemetry, analytics or third-party fonts.
   - Adding a host requires a `docs/DECISIONS.md` entry and approval.
   - Adding `'unsafe-eval'`, or `blob:` in `worker-src` or `connect-src`, requires a
     *measured* necessity, a DECISIONS entry and approval. M0 measured that neither is needed.
   - Product copy says "processed on this device, not uploaded", never "cannot leave".
3. **AI is optional.**
   - Every deterministic feature, including Guided Ask, works without WebGPU or a model
     (NFR-AI-001).
   - Nothing outside `src/agent/providers/webllm` and the LLM worker may import WebLLM.
4. **Numbers come from the deterministic engine** (DuckDB-WASM and typed stats modules), never
   from the LLM.
5. **No execution of model-generated code** (JS, Python or SQL). LLM output is schema-validated
   JSON that selects registered read-only tools.
6. **Integrity:**
   - Original files are write-once.
   - Dataset versions are append-only.
   - Rows are never deleted, values never imputed, and values never nulled without approval
     enforced *in the engine* (`docs/DATA_INTEGRITY.md`).
   - Ambiguity is never guessed silently.
7. **No fake product.**
   - No non-working buttons, placeholder numbers, or dummy data shown as analysis.
   - Sample datasets are always labelled "Sample data (synthetic)".
8. **Honest claims.** Never imply sync or cloud backup, universal file compatibility, causation
   from observational data, or that other AI tools "can't" do something.

## Architecture in one screen

- `src/engine/` is the framework-free deterministic core: ingest, storage, duckdb, query,
  profile, transform, analytics, evidence, dashboards, workspace. **No React or DOM imports.**
  Testable in Node.
- `src/agent/` contains the providers (webllm, ollama later, fake), the controller state
  machine, tools, prompts and guardrails. **No React or DOM imports.**
- `src/workers/` holds the ingest, analytics and llm workers. DuckDB-WASM runs its own worker.
- Storage: OPFS for originals and Parquet versions, IndexedDB (Dexie) for metadata, Cache Storage
  for models.
- Engine loading: a service worker serves the pinned DuckDB wasm from jsDelivr after an SRI
  check. The parquet extension is self-hosted (`custom_extension_repository`), because it is
  not built into duckdb-wasm 1.32.0.
- Checksums: the source file has a byte SHA-256. Each version has a full-row SHA-256
  (`dm-rowsha256-v1`, `docs/DATA_INTEGRITY.md` §5.1).
- Every interface is a versioned Zod spec: ImportSpec, Step, QuerySpec, ToolCall,
  EvidenceRecord, DashboardSpec, WorkspaceManifest.

Details are in `docs/ARCHITECTURE.md` and `docs/AGENT_DESIGN.md`.

## Conventions

- TypeScript strict mode. Biome for lint and format. Prefer small pure functions in the engine.
  Heavy work goes in workers with `AbortSignal` and progress events.
- **Dependencies:**
  - Pin `@duckdb/duckdb-wasm` to an exact version (npm `latest` is a dev build).
  - Install SheetJS from the `cdn.sheetjs.com` tarball, **never** the npm `xlsx` package (CVEs).
  - Before adding any dependency, check its license, maintenance and size, and justify it in the
    PR. Prefer no new dependency.
- **Numerics:** DECIMAL and BIGINT cross into JS as string or BigInt, never as a lossy `number`.
  Open DuckDB with `castBigIntToDouble: false, castDecimalToDouble: false`. Arrow JS then
  delivers these (measured in M0):
  - DECIMAL arrives as unscaled 128-bit words, and our formatter applies the scale.
  - TIMESTAMP arrives as epoch **milliseconds**, which loses the microseconds. Format timestamps
    in SQL, or fetch `epoch_us(...)`.

  Never use `new Date(someString)`. Dates are naive, and the engine owns date logic.
- **Untrusted content** (headers, cells, sheet names, model text) is rendered as text only. No
  `dangerouslySetInnerHTML`, and no links or images from data or model output.
- **Analytics:** every analytical result emits an `EvidenceRecord`. Every analysis declares
  suitability preconditions.
- No file in `dist/` may reach 24 MiB (Cloudflare Pages limit: 25 MiB).
- Make small, scoped changes. Don't rewrite working code or make unrelated changes.

## Design, UX and writing standards (permanent, M1 to M7)

The product owner set these on 2026-12-15. They are product requirements for the whole app and
every milestone. The full rules are in `docs/UI_UX_SPEC.md`: §1 (identity and what to avoid), §4.2
(charts), §5.6 (dashboards), §6 (states), §10 (copy) and §11 (design review).

- **Goal:** DataMind looks and feels like a mature, distinctive analytics product made by an
  experienced design team, never like a generic AI SaaS template or a university project.
  Professional analytics tools set the quality bar. Learn from them, don't copy them.
- **Visual:** careful typography, spacing, alignment and hierarchy. A restrained palette with one
  accent. Everything comes from the design tokens and shared components. Readable tables and
  charts come first. Responsive and accessible.
- **Never:** purple or blue gradients, glow, glassmorphism, AI sparkles, robots or other AI
  imagery, heavy rounding, nested cards, decorative animation, generic chatbot templates, or
  decoration that competes with data. Don't build every section from the same cards: each section
  gets the layout its function needs.
- **UX:** every implemented feature has designed loading, empty, success and error states. Loading
  says what is happening. Empty states point to a useful next action. Errors say what happened, why
  and what to do. Keyboard access throughout. Never trade usability for appearance.
- **Copy:** **never use an em dash (U+2014) in user-facing text.** Write clear, natural, concise,
  professional English. No marketing claims, no AI self-promotion ("unlock", "powerful",
  "seamless", "I'm here to help"), no stacked adjectives, no repetitive headings. Use meaningful
  labels and useful tooltips, and explain technical errors in plain language.
- **Charts and dashboards:** the right chart for the data shape, accurate labelled axes, consistent
  formatting, no effects. KPIs, filters, tables and charts work together as one analysis.
- **Integrity:** every control does what it says. Every nav item leads to a working section or an
  honestly labelled future one. No fake charts or results. Sample data is always labelled (hard
  constraint 7).
- **Reuse:** extend the established components and patterns. Don't redesign an existing component
  without a reason the user has agreed to.

## Testing (see `docs/TESTING_STRATEGY.md`)

- Statistics need Python oracle tests (`tests/oracle/`, uv, dev-only). Transforms need property
  tests (fast-check). User flows need Playwright E2E. The privacy network test must stay green.
- A feature is done only when its tests pass and it has been verified on the Pages preview, not
  when the UI looks right.
- CI cannot run WebGPU. Use the Fake LLM provider in tests. Live evals run manually
  (`npm run eval`).

## Milestone workflow

Follow this for every milestone:

1. Read the relevant docs and the existing code.
2. Propose a short plan.
3. Implement the scope only.
4. Run tests and fix failures.
5. Verify in a browser and on the preview deployment.
6. Run the design review (`docs/UI_UX_SPEC.md` §11) on every new or changed screen, and fix what
   it finds. Skip this step only if the milestone changes no user-facing UI.
7. Update `docs/ROADMAP.md`, `docs/DECISIONS.md` (with measured numbers) and the requirement
   status.
8. Report what was done, what was verified, the design review result and what remains.

Ask before any major architectural change.

## Commands

Defined in M0 Part B. Use the npm cache on D: (`npm_config_cache=d:/Projects/DataMind/.cache/npm`).

- `npm run dev`: Vite dev server. It has no CSP: test CSP behaviour on the built output only.
- `npm run build`: vendors and hash-checks the parquet extension, runs `vite build`, then fails if
  any `dist/` file reaches 24 MiB.
- `npm run serve:dist`: serves `dist/` with `public/_headers` applied, the Pages SPA fallback, and
  `--report-csp` for a local CSP report collector. Use it for E2E instead of `vite preview`,
  which ignores `_headers`.
- `npm run typecheck` (TypeScript 7), `npm run lint` (`biome ci`), `npm run format`.
- `npm test`: Vitest unit tests (Node).
- `npm run e2e`: Playwright smoke test on the build. It starts `serve:dist` itself, uses the
  installed Edge locally, and targets a deployment when `DM_BASE_URL` is set.
- Build scripts are `.ts` files run directly by Node 24 (`node scripts/x.ts`), so keep them to
  erasable TypeScript syntax.
- Planned: `npm run test:browser`, `npm run eval`, `npm run bench`,
  `uv run python tests/oracle/generate.py`.

## Environment (Windows 11 dev laptop)

- Shells: PowerShell 5.1 (no `&&`) and Git Bash. Node 24.19, npm 11.17, uv 0.13, Python 3.14
  (oracle only).
- **Drive C: has little space (about 9.5 GB free on 2026-12-15).**
  - Keep large artifacts on D:: the npm cache (`d:/Projects/DataMind/.cache/npm`), generated
    fixtures, and spike browser profiles.
  - Local Playwright uses the **installed Edge and Chrome** (`channel: 'msedge' | 'chrome'`), so
    there is no browser download.
  - The user's own browser profile, including OPFS and the model cache, lives on C:.
- GPU is an Intel UHD 620 (gen-9, `shader-f16` supported). This is the low-end test device for
  WebGPU and WebLLM. Headless Edge reaches the real GPU, so model runs can be headless.
  - **WebLLM runs on this laptop caused Windows GPU driver resets** (FEASIBILITY §6.7). Each
    reset briefly blanks the whole display. Run one model at a time and keep runs short and
    spaced. Never retry a lost device in a loop: Windows bugchecks after 5 resets in 60 s.
- The M0 spike harness is in `spikes/m0-feasibility/` (`node scripts/run.mjs <experiment>`). It
  is throwaway experiment code, not app code.

## Documentation index

| Doc | Purpose |
|---|---|
| `docs/FEASIBILITY.md` | M0 measured results (method, numbers, conclusions), kept apart from assumptions |
| `docs/PRODUCT_BRIEF.md` | Vision, users, scope, honesty rules, assumptions |
| `docs/REQUIREMENTS.md` | FR and NFR with IDs and acceptance criteria |
| `docs/ARCHITECTURE.md` | Components, data flows, storage, limits, security, deployment, stack |
| `docs/DATA_INTEGRITY.md` | Invariants, versioning, steps and risk classes, evidence, workspace format |
| `docs/AGENT_DESIGN.md` | Controller, tools, schemas, guardrails, verification, evals |
| `docs/UI_UX_SPEC.md` | Design standards, shell, tokens, screens, states, accessibility, copy rules, design review |
| `docs/ROADMAP.md` | Milestones, exit criteria, v0.1 definition of done |
| `docs/TESTING_STRATEGY.md` | Test layers, fixtures, oracle, CI |
| `docs/DECISIONS.md` | ADRs, superseded choices, open decisions, risks, measurements |
