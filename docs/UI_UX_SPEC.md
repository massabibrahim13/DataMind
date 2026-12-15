# DataMind — UI/UX Specification

| | |
|---|---|
| Status | v0.3: approved with M0-review corrections |
| Date | 2026-12-15 |
| Stack | React 19 · Tailwind CSS 4 · shadcn/ui (owned source) · Apache ECharts 6 · TanStack Table |

## 1. Design intent

DataMind should feel like a serious analytics workstation: calm, dense where it needs to be,
and precise. It takes its conventions from professional BI and data tools:

- a persistent navigation rail
- a context bar showing *which* data you are looking at
- tables as first-class citizens
- charts with real axes and units
- inspectors in side panels
- explicit edit and view modes for dashboards

### Principles

1. **Content over chrome.** Data, charts and findings get the space. Panels use borders, not
   floating cards.
2. **Always show context.** Project, dataset, version and filters are visible wherever numbers
   appear.
3. **Every number can be inspected.** Evidence is one click away.
4. **Honest states.** No fake progress, no placeholder numbers, no "AI magic" language.
5. **One pattern per problem.** The same dialog, inspector, table and chart behaviour appear
   everywhere.

### Avoid

- marketing hero pages
- gradients and glassmorphism
- decorative cards and stat tiles that aren't tied to data
- heavy rounded "bubble" containers
- emoji UI
- sparkles icons for AI
- animations that delay work
- placeholder lorem or demo numbers outside the clearly labelled sample datasets

## 2. Application shell

```
┌────────────────┬──────────────────────────────────────────────────────────────────┐
│ DataMind       │ Project: Q4 Sales ▾  ›  Datasets  ›  sales_2026  ·  v4 (head) ▾   │
│                │                                         ⌘K Search   ● AI: Ready   │
│ ▣ Overview     ├──────────────────────────────────────────────────────────────────┤
│ ▤ Data Library │  Page title                                       [Secondary] [Primary] │
│ ✎ Cleaning     │  One-line context (rows · columns · version · last change)        │
│ ⌕ Explorer     │  ──────────────────────────────────────────────────────────────   │
│ ▦ Dashboards   │                                                                   │
│ ◇ AI Advisor   │  Page content                                                     │
│ ☰ Reports      │                                                                   │
│                │                                                                   │
│ ────────────── │                                                                   │
│ ⚙ Settings     │                                                                   │
│ Stored in this browser · 1.2 GB · Persistent ✓                                     │
└────────────────┴──────────────────────────────────────────────────────────────────┘
```

| Element | Spec |
|---|---|
| Sidebar | 232 px expanded, 56 px collapsed (icon + tooltip). Persistent. The collapsed state is remembered. Sections in this order: Overview, Data Library, Cleaning Studio, Data Explorer, Dashboards, AI Advisor, Reports, and Settings pinned at the bottom. |
| Context bar | Project switcher › breadcrumbs › dataset and **version selector** (shows head, pinned versions, and "computed on vN" warnings). Command palette (`Ctrl/⌘+K`). AI status chip (Ready / Downloading 43% / Unavailable / Off). |
| Storage footer | Always visible: "Stored in this browser", usage, persistence state. Clicking opens Settings → Storage. Never says "saved to cloud" or "synced". |
| Page header | Title, one-line context, at most two actions: one primary and one secondary. Other actions go in an overflow menu. |
| Inspector | A right-side panel (360–420 px, resizable) for evidence, column details and step details. It does not cover the content on screens ≥ 1440 px. |

## 3. Design tokens

### 3.1 Color (light and dark themes, defined as CSS variables)

| Role | Usage | Rule |
|---|---|---|
| `neutral-0…950` | Backgrounds, borders, text | Text uses 900/50. Secondary text uses 600/400. Borders use 200/800. |
| `accent` (restrained blue) | Primary actions, focus, selection, links | One accent only |
| `info` / `warning` / `danger` / `success` | Status, issue severity, validation | Never the only signal: always paired with an icon or text |
| `claim-*` | Claim-kind badges (observation, association, hypothesis, forecast, assumption, recommendation) | Distinguished by label and icon, with color as a secondary cue |

Contrast: text ≥ 4.5:1, large text and UI components ≥ 3:1, in both themes. This is checked
automatically (TESTING_STRATEGY §8).

### 3.2 Chart colors

- **Categorical.** An 8-hue palette safe for color-vision deficiency. Series beyond 8 are grouped
  as "Other" or shown in small multiples.
- **Sequential.** A single-hue scale.
- **Diverging.** Blue ↔ neutral ↔ orange, never red ↔ green.
- **Deltas.** Shown with a sign, an arrow and text. Coloring depends on **measure polarity**
  ("higher is better", "lower is better", or neutral, set per measure). The default is neutral,
  with no good/bad coloring, because a rise in costs is not "good".
- The final palette values are produced and validated in M4 with the dataviz workflow (contrast
  plus CVD simulation) and recorded here.

### 3.3 Typography

- **UI font.** Inter (OFL), self-hosted variable font, with no third-party font requests. Mono:
  JetBrains Mono (OFL) for SQL, IDs and checksums.
  - **Packages:** `@fontsource-variable/inter` and `@fontsource-variable/jetbrains-mono` (OFL
    fonts, MIT packaging), bundled by Vite into `dist/assets`, so `font-src 'self'` holds.
  - Only the Latin and Latin-extended subsets are imported (≈ 100–150 KB of woff2 in total,
    checked by the size budget).
- **Base size.** 14 px. Scale: 12 · 13 · 14 · 16 · 20 · 24 · 30. Line height 1.45 for body,
  1.2 for headings.
- **Numbers.** Tabular figures (`font-variant-numeric: tabular-nums`) in tables, KPIs and axes.
  Right-aligned in tables.

### 3.4 Spacing, shape and elevation

- 4 px base grid. Page padding 24 px. Section gap 24–32 px. Panel padding 16 px.
- Radius: 6 px for controls, 8 px for panels and dialogs, full for badges only.
- 1 px borders define structure. Shadows only for overlays (popovers, dialogs, dropdowns).
- Two densities: Comfortable (default) and Compact (tables, 28 px rows).

### 3.5 Motion

- 120–180 ms ease-out for overlays and panel transitions only. No motion on data.
- `prefers-reduced-motion` disables all non-essential transitions.

## 4. Data presentation rules

### 4.1 Number and date formatting by semantic role

| Role | Table | KPI | Axis |
|---|---|---|---|
| Currency | `1,234.50 €` | `1.23 M €`, with the exact value on hover | Compact with unit in the axis title |
| Count | `12,044` | `12.0 K` + exact on hover | Compact |
| Ratio / percent | `12.4%` | `12.4%` | `%` |
| Measurement | Declared precision | Declared precision | Compact |
| Identifier | Monospace, never aggregated | — | — |
| Date | Locale format (Settings). ISO in technical views. | Period labels: `2026-Q3`, `Mar 2026` | Grain-aware ticks |

- Negative numbers use a true minus sign (−).
- Nulls display as a muted "null" in tables and "No data" in tooltips. Nulls never display as 0.
- Partial periods are labelled ("Dec 2026, partial: 14 of 31 days") and drawn hatched or dashed.

### 4.2 Chart rules

- Each chart has a **title that states the finding or question** (for example "Revenue by month,
  2025–2026"), axis titles with units, a source line ("sales_2026 · v4 · 12,003 rows ·
  filters: Region = North"), and an evidence link.
- Chart type is chosen by data shape:
  - time × measure → line or area
  - category × measure → bar (sorted descending unless the categories are ordinal)
  - two measures → scatter, with n shown
  - distribution → histogram, with binning stated
  - part-to-whole with ≤ 6 parts → donut, otherwise bar
- Bar axes start at zero. Line axes may not, and when they don't, the y-range is marked.
- Every chart has **"View as table"**, a text summary for screen readers, and CSV/PNG export.
- No 3D, no dual axes unless explicitly configured with clear labelling, and no rainbow palettes.

### 4.3 Tables

- Sticky header with name, type icon, role, null % bar and a mini distribution (sparkline or top
  values).
- Virtualized rows. Paging is done in the engine. Footer: "Rows 1–200 of 1,204,331".
- Sorting, column filters, column resize and pinning. Monospace for IDs. Long text truncated with
  full text in the inspector.
- In the Cleaning Studio, whitespace is visualized (`·` for leading or trailing spaces) and
  changed cells are highlighted with before/after on hover.

## 5. Screens

### 5.1 Overview

- **Purpose.** A project home that answers "what's here and what needs attention".
- **Content:**
  - dataset list with row counts, head version, quality score and last change
  - Auto-Insights (top 5, each with evidence)
  - open quality issues by severity
  - recent dashboards, analyses and conversations
  - model and storage status
- **Empty project.** A drop zone ("Import CSV or Excel") with **"Open sample dataset"** as a
  secondary action. Samples are labelled "Sample data (synthetic)" everywhere they appear. A
  capability panel shows what this browser supports (engine, storage persistence, WebGPU).

### 5.2 Data Library

- Table of sources and datasets: file name, format, size, SHA-256 (short, copyable), sheets,
  datasets, versions, imported at.
- Dataset detail tabs:
  - Schema: columns, types, roles, units and polarity, all editable
  - Versions: lineage graph and list
  - Quality: the report
  - Import spec
  - Audit
- Relationship suggestions between datasets (FR-ING-015) are shown as dismissible suggestions
  with overlap statistics.

### 5.3 Import flow (full-page wizard, 3 steps)

1. **Detect.** Format, encoding, dialect or sheets, and detected tables, each with a confidence
   level. Sheet picker with thumbnails of the grid layout, showing detected regions and header
   rows outlined.
2. **Review.** Interpreted preview grid with a raw/interpreted toggle. Per-column type, role,
   locale and format controls. **"Needs decision" items are blocking**, listed at the top
   ("Dates in `order_date` could be DD/MM or MM/DD: choose").
3. **Confirm.** Summary of row count, columns, rejected lines and cast failures, with links to
   inspect them. Then "Create dataset".

Errors appear inline with cause, consequence and next step. For example: "This workbook is
password-protected. DataMind can't read encrypted files. Remove the password in Excel and
import again."

### 5.4 Cleaning Studio

```
┌ Issues ───────────────┬ Preview ─────────────────────────────────────┬ Recipe & history ───────┐
│ ▲ High · 2            │ [Before | After | Side-by-side]               │ v1 Import · sales.xlsx   │
│   Duplicate rows (41) │ Grid with changed cells highlighted           │ v2 Trim whitespace       │
│ ■ Medium · 4          │ Impact: rows 12,044 → 12,003 (−41, −0.34%)    │    1,203 cells           │
│   Region variants (4) │ Column stats before → after                   │ v3 Standardize Region ◀  │
│ ● Low · 6             │                                               │    head                   │
│   Whitespace (1,203)  │ [Apply… ] [Discard]                           │ [Undo] [Redo] [Audit]    │
└───────────────────────┴───────────────────────────────────────────────┴──────────────────────────┘
```

- Selecting an issue loads its proposed step and shows the following in the preview:
  - the problem statement and proposed correction
  - affected rows and columns
  - before/after statistics
- Consequential steps open a confirmation dialog that restates the impact in numbers and requires
  an explicit button labelled with the action ("Remove 41 duplicate rows"). Never a generic "OK".
- Category standardization uses a mapping table. Each fuzzy suggestion has its own checkbox,
  unchecked by default. Exact normalized-key groups are pre-checked.
- Undo and redo move the head between versions, with a toast that offers the reverse action.
- Requires a viewport ≥ 1024 px. Smaller screens get a message, not a broken layout.

### 5.5 Data Explorer

- Tabs: **Table** · **Summary** (profiles) · **Group & Pivot** · **Chart** · *(later)* **SQL**.
- The filter bar shows typed predicate chips. The aggregation picker is constrained by role (sum
  is not offered for ratios or IDs).
- Each result has **Save as analysis**, **Pin to report**, **Add to dashboard** and
  **Evidence**.

### 5.6 Dashboards

- **View mode:** filter bar (date range plus dimension filters), 12-column grid of visuals, KPI
  row at the top.
- **Edit mode:** drag, resize, add visual (from a saved analysis or the chart builder), visual
  settings in the inspector. Explicit **Save** and **Discard** (no silent autosave of layout
  changes). Drafts are kept locally until saved.
- The auto-generated dashboard shows, for each visual, *why it was chosen* ("Revenue is your
  primary additive measure; order_date is the main date column").
- KPI card: label, value, comparison ("vs Q2 2026"), delta with arrow and sign, n, and the
  evidence link.
- Cross-filtering (later) is indicated by a filter chip "Filtered by: Region = North (from Revenue
  by Region)".

### 5.7 AI Advisor

```
┌ Conversation ────────────────────────────────────────────────┬ Evidence inspector ─────────┐
│ Context: sales_2026 · v4 · Standard model (on-device)        │ ev_… compare_periods        │
│                                                               │ Dataset v4 · checksum 9f3…  │
│ You: Why did revenue decrease last quarter?                   │ Filters: none               │
│                                                               │ Rows: 12,003 → used 6,114   │
│ ◇ I understood: Revenue · change · 2026-Q3 vs 2026-Q2 [edit]  │ Method: sum(revenue) …      │
│ ✓ Interpreting  ✓ Computing (3)  ✓ Writing  ✓ Verifying       │ SQL ▸                        │
│                                                               │ Result table ▸               │
│ Revenue fell 6.5% (−84,210.40) …            [Observation]    │                              │
│ North accounted for 71% of the decline …    [Observation]    │                              │
│ A price change may explain … (not tested)   [Hypothesis]     │                              │
│ [chart from evidence]  [table from evidence]                  │                              │
│ Next: [Break North down by product] [Show monthly trend]      │                              │
├───────────────────────────────────────────────────────────────┤                              │
│ [Compare ▾] [Revenue ▾] by [Region ▾] [Last quarter ▾]  [Run] │                              │
│ Type a question instead (Experimental) ▸                      │                              │
└───────────────────────────────────────────────────────────────┴──────────────────────────────┘
```

- **Claim badges.** Each claim shows its kind, citation markers that open the evidence, and a
  verification state (verified, or a ⚠ warning for unverified).
- **Run stepper.** Shows the real stages (Interpreting → Computing → Writing → Verifying) with
  timings. Cancel is always available.
- **Editable interpretation.** "I understood: …" chips let the user correct the measure, period
  or filters and re-run without retyping.
- **Default input: Guided Ask** on every device (DECISIONS ADR-018). Free-text questions are
  behind "Type a question instead (Experimental)", offered once a model is loaded. A tier that
  passes the M7 gate can make free text the default, with the device class it was measured on
  stated in Settings → AI Runtime.
- **Unavailable AI.** The Guided Ask form is the only input. A banner explains why and links to
  Settings → AI Runtime.
- **GPU lost during a question.** The run stops, the question reopens in Guided Ask (prefilled
  from the partial interpretation), and a message says the AI is off until the page is reloaded.
- **First use.** A model download dialog: tier, size, memory requirement, host, cache location,
  the speed measured on the reference device, and [Download] / [Not now]. Progress shows MB and
  %, and can be cancelled.

### 5.8 Reports

- Report list. A report editor assembles pinned findings, analyses and charts, with headings and
  free-text notes. User-written text is visually distinct from computed content.
- Export: HTML (self-contained, no external requests), Markdown, and PDF through the browser's
  print dialog with a print stylesheet. DataMind does not generate PDF files itself, and the UI
  labels the action "Print / Save as PDF".
- Every report includes an evidence appendix (dataset versions, checksums, methods).

### 5.9 Settings

- **AI Runtime.** WebGPU status, adapter, `shader-f16`, recommended tier, installed models (size,
  last used, delete), runtime selection, micro-benchmark result.
- **Storage.** Usage by project, persistence (request button), export and import workspace,
  delete project, clear all.
- **Display.** Theme, density, number and date locale.
- **About and Privacy.** The full list of external hosts and why each is used, versions, licenses.

## 6. States

| State | Pattern |
|---|---|
| Loading under 300 ms | Nothing, to avoid flicker |
| Loading over 300 ms | Skeleton matching the final layout (tables, charts) |
| Long operation over 2 s | Determinate progress where possible (import bytes, model MB), with a stage label and a Cancel button |
| Empty | One sentence explaining what goes here, plus one primary action |
| Error | What happened, why (if known), what to do. Technical details are collapsible. Never just "Something went wrong". |
| Partial results | Show what succeeded and list what failed, with reasons |
| Stale | "Computed on v3; current is v5" plus a Re-run action |
| Unavailable capability | State the capability, the reason ("This browser has no WebGPU"), and the alternative |
| Storage warning | Over 80% quota, or not persistent after N imports: a non-blocking banner with Export and Request persistence actions |

## 7. Interaction conventions

| Convention | Rule |
|---|---|
| Confirmation | Only for consequential or destructive actions. The button names the action and its object. |
| Undo | Toast with Undo for reversible actions, instead of a confirmation dialog |
| Keyboard | `Ctrl/⌘+K` command palette. `/` focuses search. `Esc` closes overlays. `Ctrl/⌘+Enter` runs. `Ctrl/⌘+Z` / `Shift+Ctrl/⌘+Z` undo or redo in the Cleaning Studio. `[` toggles the sidebar. |
| Focus | Visible 2 px focus ring (accent) on every interactive element. Logical tab order. Dialogs trap focus and restore it on close. |
| URLs | Routes and filter state live in the URL (typed search params), so views can be bookmarked locally |

## 8. Accessibility (WCAG 2.2 AA)

- Keyboard access for everything, including the dashboard grid in edit mode (move and resize
  with arrow keys).
- Charts: an `aria-label` with title and summary, a "View as table" alternative, a pattern or
  label in addition to color, and tooltips reachable by keyboard focus.
- Live regions announce progress and completion of long operations and agent stages.
- Hit targets ≥ 24×24 px.
- Zoom to 200% without loss of content.

## 9. Responsive behaviour

| Width | Behaviour |
|---|---|
| ≥ 1440 | Full layout. Inspector docked. |
| 1024–1439 | The inspector overlays. The sidebar can collapse. |
| 768–1023 | Sidebar collapsed by default. Dashboards and reports fully usable. Cleaning Studio and Explorer show a "best on larger screens" note but remain functional for review. |
| < 768 | View-only: dashboards (stacked single column), reports and conversations. Import, cleaning and editing are not offered. |

## 10. Copy guidelines

- Plain language and active voice. Statistics terms come with a short gloss on first use
  ("Spearman correlation (rank-based)").
- Precise privacy statements: "Your files are processed in this browser and are not uploaded."
  This is backed by the app's design, the CSP and an automated test. Never write "your data
  cannot leave your device" or "100% private": the CSP has documented limits (ARCHITECTURE
  §10.1).
- Persistence statements: "Stored in this browser on this device. The browser may clear it
  when storage runs low. Export a backup to keep a copy." Never "saved" without "in this
  browser".
- Never "AI magic", "instantly", "guaranteed insights" or "100% accurate".
- Describe AI as "on-device model". Name it in Settings.
- Uncertainty is explicit: "Association, not causation", "Not tested by the data", "n = 23
  (small sample)".
