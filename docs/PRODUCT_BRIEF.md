# DataMind — Product Brief

| | |
|---|---|
| Status | v0.3: approved with M0-review corrections (browser-only, zero-cost architecture) |
| Date | 2026-12-15 |
| Related | [REQUIREMENTS](REQUIREMENTS.md) · [ARCHITECTURE](ARCHITECTURE.md) · [ROADMAP](ROADMAP.md) · [DECISIONS](DECISIONS.md) |

## 1. Summary

DataMind is a browser-based AI data analyst and business advisor. A user opens a public web
address, drops in a CSV or Excel file, and gets the following:

- a reviewed and validated import of the file
- a data quality report
- a Cleaning Studio with reversible, audited transformations
- deterministic statistical analysis
- interactive dashboards
- a conversational advisor whose answers are grounded in computations on the user's own data

All data processing happens on the user's device, inside the browser. The application is a
static site on a free `*.pages.dev` subdomain. It uses no paid AI API and no paid
infrastructure.

## 2. Problem

- Many people who run a business, a department or a study have spreadsheets but no Python,
  SQL or statistics. Their analysis is limited to pivot tables and guesswork.
- General-purpose chat assistants can analyze data, but users usually cannot see which rows,
  filters, versions and methods produced a number. The data also has to be uploaded to a
  third-party service.
- BI tools such as Power BI or Tableau are powerful, but they take time to learn. They also
  assume the data is already clean, and they cost money once you go beyond basic use.

## 3. Target users

| Persona | Needs | What success looks like |
|---|---|---|
| **Business operator** (owner, manager, coordinator) | Plain-language answers, KPIs, "what should I look at next" | Gets a trustworthy dashboard and three evidence-backed findings within minutes, without any jargon |
| **Junior analyst / student** | Speed, transparency, exportable results | Can see and reproduce every number, and export the cleaned data, charts and reports |
| **Privacy-constrained user** | Analysis without uploading data anywhere | Can see, on the About and Privacy page, every host the app contacts and why. Can confirm in the browser's network tools that no file content is sent. |

Out of scope for v1: data engineering teams, multi-user organizations, live database connections
and real-time sources.

## 4. Value proposition and differentiation

DataMind is **evidence-first, reproducible and private by construction**.

1. **Every analytical number is computed, never generated.** A deterministic engine
   (DuckDB-WASM plus typed statistics modules) computes every result. The language model chooses
   which registered tool to run and explains the result. It never calculates numbers.
2. **Every result is traceable.** An evidence record stores the following:
   - the dataset and version
   - the columns, filters and assumptions
   - the method and its parameters
   - row counts and sample sizes
   - the cleaning history behind that version
3. **Files are processed on the device and are not uploaded.**
   - The app never sends dataset content over the network. Every external request is a GET
     for a static, versioned asset: the engine binary, and model files if the user opts in.
   - A strict Content-Security-Policy allowlist adds a browser-enforced second line of
     defence.
   - An automated test checks that no request carries dataset content.

   The CSP has documented limits (ARCHITECTURE §10.1), so the claim is "not uploaded", never
   "cannot leave".
4. **Nothing is silently changed.** The original files are immutable. Every cleaning step is
   previewed, explained, recorded and reversible.
5. **Zero cost to run.** The product uses a free static host and an optional, free
   open-weight model that runs on the user's GPU.
6. **AI is optional.** Import, quality, cleaning, analytics, dashboards, reports and Guided Ask
   work fully without WebGPU or a model download. The model adds free-text questions and prose
   narration on top of the same deterministic tools.

### Honesty rules for positioning

- Do not claim that other AI products "cannot" do something. Claim only what DataMind
  demonstrably does: traceability, reproducibility, on-device processing and data-integrity
  guarantees.
- Do not overstate the in-browser model. It is a small model (1.7B–4B parameters). Its role is
  to route questions and write narrative, not to provide deep reasoning. The value comes from the
  deterministic engine.
- Never imply cloud sync, backup or cross-device access. Data lives in one browser profile on one
  device until the user exports it.

## 5. Product principles

1. **Evidence before eloquence.** A short answer backed by evidence beats a fluent answer
   without it.
2. **Never silently change data.** Every consequential change needs a preview, an explanation
   and approval, and is recorded.
3. **Deterministic core, AI on top.** Import, cleaning, analytics, dashboards and reports work
   fully without the language model.
4. **Honest capability.** State the limits of the browser, hardware, dataset size and model
   quality where the user needs to know them.
5. **Local by default, explicit about the network.** Every external request (app code, engine
   binary, model weights) is listed and justified.
6. **Professional restraint.** The product looks like an analytics tool, not an AI demo.

## 6. Scope

### v0.1: first end-to-end version (see [ROADMAP](ROADMAP.md) §3)

- Import of CSV, XLSX, XLSM (values only), XLS, with an import preview and corrections
- Data Library, with original files preserved and checksummed
- Data quality report
- Cleaning Studio, with versioning, undo/redo and an audit log
- Data Explorer: table, filters, group-by, descriptive statistics, distributions,
  correlations, time series and trends, with evidence records
- Dashboards v1: automatic generation, KPI cards, core chart types, filters, save and reopen,
  PNG and CSV export per visual, and print to PDF through the browser
- AI Advisor v1: an **optional** WebLLM in-browser model, typed tool registry and
  evidence-verified answers. Guided Ask and Auto-Insights give the same tools and evidence
  without any model.
- Reports v1: quality report and analysis report, exportable
- Workspace export and import (a single file), persistence status, storage management
- Public deployment at `https://datamind-analytics.pages.dev`

### Later

- Segmentation and clustering, regression and classification, time-series anomaly detection,
  forecasting, what-if scenarios
- Dataset replacement with schema and metric comparison, and recipe replay
- Cross-filtering, richer dashboard export, a read-only SQL console
- An optional Ollama runtime, expanded agent tools, and AI-built dashboards
- Offline support (PWA) and multi-threaded engine performance

### Non-goals

- User accounts, cloud storage, sync, sharing or collaboration
- Live database or API connectors
- Execution of model-generated code (Python, JavaScript or free-form SQL)
- Paid AI APIs or paid hosting
- Editing on phones (dashboards and reports may be *viewable* on mobile)

## 7. Non-negotiable constraints

| Constraint | Consequence |
|---|---|
| Public on a free `*.pages.dev` subdomain from the start | Static SPA on Cloudflare Pages Free, deployed from Git |
| No paid AI APIs | WebLLM (on-device, WebGPU) is the primary runtime. Ollama is an optional local runtime. |
| No paid hosting | No application server. Compute and storage live in the browser. |
| Raw datasets stay in the browser | The app never uploads dataset content. A CSP `connect-src` allowlist is a browser-enforced second line of defence, and an automated test checks that no request carries data. |
| AI is optional | Every deterministic feature, including Guided Ask, works without WebGPU or a model (NFR-AI-001) |
| Deterministic, reproducible analytics | DuckDB-WASM is the single compute engine. Typed specs, not free-form generation. |

## 8. Limitations users must be told about

| Limitation | What we communicate | Where |
|---|---|---|
| AI needs WebGPU | Supported browsers and devices, plus a capability check | Settings → AI Runtime, Advisor empty state |
| One-time model download | Standard ≈ 1.0–1.1 GB · Quality ≈ 2.4 GB | Before any download, with explicit consent |
| GPU / shared memory | Standard ≈ 2.0–2.2 GB · Quality ≈ 3.9 GB | Model picker |
| AI speed | Measured on a 2019 laptop with integrated graphics: about 40–60 s to interpret one question and about 2 minutes with narration, using the smallest model. Faster GPUs are expected to be quicker, but that is not yet measured. | Download consent dialog, Ask screen while running |
| AI stability | On some integrated GPUs the browser can lose the GPU during AI work (measured on the development laptop). The AI then turns off until the page is reloaded. Guided Ask and every other feature keep working. | Message shown when it happens, help |
| Dataset size | **Comfortable:** CSV ≤ 1M rows and 100 MB, or Excel ≤ 1M cells and 10 MB. **Large** (slower, with a warning): CSV ≤ 5M rows and 400 MB, or Excel ≤ 8M cells and 100 MB. Larger files are rejected with guidance (ARCHITECTURE §9.2, measured on a 32 GB laptop). | Import screen |
| Persistence | Stored in this browser on this device. Chrome and Edge do not grant persistent storage automatically (measured), so the browser may clear data under storage pressure. Export regularly. | Persistent footer indicator, Settings → Storage, prompt after first import |
| Small-model quality | The advisor uses a small on-device model. Numbers come from the engine, and the narrative can be imperfect. | Advisor header, help |

## 9. Success metrics

**Product quality**

- Time from dropping a 100k-row file to the first validated insight is under 3 minutes on a
  mid-range laptop.
- 100% of numbers in AI answers either match a cited evidence record or are visibly flagged as
  unverified.
- No request leaves the allowlisted hosts during the end-to-end suite, and no request payload
  contains dataset content (automated test).
- Every dataset version can be recomputed from its original file with an identical full-row
  SHA-256 checksum.
- Agent eval targets on the published eval set. Most tool calls come from deterministic
  playbooks (ADR-015), so the gating metrics measure the model's actual job, which is
  interpretation:
  - **intent accuracy ≥ 85%**
  - **column-mapping accuracy ≥ 80%** (measures and dimensions exactly right)
  - at least 95% valid arguments after validation
  - at least 95% correct refusals of unanswerable questions
  - tool-selection accuracy is reported only for the PlanLLM path (intent `other`)

  These targets are refined after the M6 baselines. A tier that misses them keeps Guided Ask
  as its default entry (ROADMAP M7).

**Engineering and portfolio**

- Public URL live from Milestone 0, with every merge deployed through Git.
- Line coverage of at least 90% on the `src/engine` modules, plus reference-oracle tests for all
  statistics.
- Documented architecture decisions, with trade-offs and rejected alternatives.

## 10. Assumptions

| ID | Assumption | Revisit if |
|---|---|---|
| A1 | One user per browser profile, with no authentication | Sharing or collaboration becomes a goal |
| A2 | English UI in v1. Numbers and dates are interpreted using a per-dataset locale. | Non-English users are targeted |
| A3 | Desktop or laptop browsers are primary. Full editing (import, cleaning, Explorer) needs a viewport ≥ 1024 px wide. 768–1023 px is functional, with a "best on larger screens" note. Below 768 px is view-only (UI_UX_SPEC §9). | Mobile usage is significant |
| A4 | Typical datasets are under 1M rows and under 100 columns | Users bring larger data |
| A5 | Users who want AI accept a one-time model download. Users who do not lose nothing except free-text questions and prose narration. | Download size blocks adoption |
| A6 | Free tiers (Cloudflare Pages, jsDelivr, Hugging Face downloads, GitHub) stay available on current terms | Any provider changes terms |
| A7 | The project is developed by one person with Claude Code, on a Windows 11 laptop (see ARCHITECTURE §13) | Team changes |
