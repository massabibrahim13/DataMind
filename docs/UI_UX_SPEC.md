# DataMind: UI/UX specification

| | |
|---|---|
| Status | v0.4: approved with M0-review corrections. Permanent design, UX and writing standards added (§1, §6, §10, §11). |
| Date | 2026-12-15 |
| Stack | React 19 · Tailwind CSS 4 · shadcn/ui (owned source) · Apache ECharts 6 · TanStack Table |

## 1. Design intent

> **Permanent standards.** The product owner set the design, UX and writing standards in this
> section and in §4.2, §5.6, §6, §10 and §11 on 2026-12-15. They are product requirements, not
> preferences. They apply to the whole application and to every milestone from M1 to M7. §11 is
> the review that must pass before any milestone is declared complete.

DataMind should look and feel like a mature analytics product built by an experienced product
design team. It must not look like a generic AI-generated SaaS template or a university project.
The interface should be distinctive, consistent and pleasant to use. It should feel calm, dense
where the work needs density, and precise. Professional analytics and BI tools set the quality
bar. Learn from their conventions, but don't copy their interfaces. DataMind takes these
conventions from them:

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
   everywhere. Extend the established components. Don't redesign an existing component unless
   there is a reason the product owner has agreed to.
6. **Layout follows function.** Each section gets the layout its task needs: a table workspace
   for the Data Library, a three-pane studio for cleaning, a grid of linked visuals for
   dashboards, a conversation with an evidence inspector for the Advisor. Sections are not
   assembled from the same collection of cards.
7. **Usability before appearance.** A visual choice that makes a task slower, less readable or
   less accessible is the wrong choice.

### Visual identity

The identity comes from craft, not decoration. Every screen is judged on:

- **Typography:** a carefully chosen typeface, a clear type scale, and tabular figures for
  numbers (§3.3).
- **Spacing and alignment:** one spacing grid, consistent alignment edges, and proportions that
  give data the space.
- **Hierarchy:** one clear focal point per screen, with secondary information visibly secondary.
- **Colour:** a restrained palette with one accent (§3.1). Colour carries meaning, not
  decoration.
- **Tokens:** every colour, size, radius and shadow comes from the design tokens (§3), and every
  component uses the shared styles.
- **Data:** readable tables (§4.3) and charts (§4.2) are the centre of the product.
- **Whitespace:** used to group and separate, never to pad out a screen with nothing to show.
- **Consistency:** the same navigation and interaction patterns everywhere (§7).
- **Responsive and accessible:** §8 and §9 apply to every screen.

### Avoid

- generic AI landing pages, marketing hero pages and SaaS template looks
- purple and blue gradients, glowing effects and glassmorphism
- sparkles, robots and other AI imagery or decoration
- heavy rounded "bubble" containers, nested cards and containers that add no structure
- decorative cards and stat tiles that aren't tied to data
- the same card grid repeated across sections, and repetitive dashboard layouts
- generic AI chatbot templates (the Advisor is an analysis tool with evidence, §5.7)
- emoji UI
- decorative animation, and any animation that delays work
- clutter, and decoration that competes with the data
- controls that do nothing (a control appears only when its feature works)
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
| `neutral-0…950` | Backgrounds, borders, text | Text uses 900/50. Secondary text uses 600/400. Borders use 200/800; interactive control borders (`--input`) meet ≥ 3:1 in both themes. |
| `accent` (Deep Mineral Teal: `#006869` light, `#57BEBE` dark) | Primary actions, focus, selection, links | One accent only (`oklch(0.46 0.095 196)` light, `oklch(0.74 0.095 196)` dark; DECISIONS ADR-026) |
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

- **UI font.** IBM Plex Sans Variable (OFL-1.1), self-hosted variable font, with no
  third-party font requests. Mono: JetBrains Mono Variable (OFL-1.1) for SQL, IDs and
  checksums.
  - **Packages:** `@fontsource-variable/ibm-plex-sans` and `@fontsource-variable/jetbrains-mono`
    (OFL fonts, MIT packaging), bundled by Vite into `dist/assets`, so `font-src 'self'` holds.
  - Only the Latin and Latin-extended subsets are imported (`76.67 kB` + `55.59 kB` = `132.26 kB`
    of woff2 in total, measured in `dist/assets/`).
- **Base size.** 14 px. Scale: 12 · 13 · 14 · 16 · 20 · 24 · 30. Line height 1.45 for body,
  1.2 for headings.
- **Numbers.** IBM Plex Sans provides native tabular figures by default; `font-variant-numeric:
  tabular-nums` is still applied explicitly on tables, KPIs and axes. Right-aligned in tables.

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
| Identifier | Monospace, never aggregated | Not used | Not used |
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
- No visual effects: no shadows, gradients or glow on marks, and no animation on data (§3.5).
- Formatting follows §4.1 in every chart, tooltip, legend and KPI, so the same value always reads
  the same way.
- Interactive where it helps the question (tooltips, legend toggles, drill-down, cross-filter),
  and still readable as a static image or printout.
- Readable at any dataset size: thin out axis labels, group long tails into "Other", aggregate
  dense series, and use small multiples instead of overplotting. When data is reduced for
  display, the chart says so.
- A legend appears whenever there is more than one series. Direct labels are preferred where
  they fit.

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

- Dashboards should read like a professional BI product. KPI cards, filters, tables and charts
  work as one analysis, not as a gallery of separate cards:
  - every filter visibly states which visuals it applies to
  - each KPI opens the table or chart behind it
  - visuals that share a measure share its formatting, colour and scale
- Layouts follow the data. The auto-generated layout is chosen from the dataset's measures,
  dimensions and dates, so two different datasets should not produce the same template.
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

Every implemented feature has designed and tested loading, empty, success and error states.
A feature without them is not done.

| State | Pattern |
|---|---|
| Loading under 300 ms | Nothing, to avoid flicker |
| Loading over 300 ms | Skeleton matching the final layout (tables, charts), or a label that says what is loading ("Loading the analysis engine") |
| Long operation over 2 s | Determinate progress where possible (import bytes, model MB), with a stage label and a Cancel button |
| Empty | One sentence explaining what goes here, plus one primary action that moves the user forward |
| Success | A short, specific confirmation of what changed ("Removed 41 duplicate rows. Version 5 created."), with Undo when the action is reversible. A toast that closes itself, never a blocking dialog. Silent when the result is already visible on screen. |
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

These rules cover all user-facing text: UI labels, headings, tooltips, empty states, errors,
notifications, answer templates, exported reports and the README.

- **Never use an em dash (U+2014, —)** in user-facing text. Use a colon, a comma, parentheses or
  a new sentence. An en dash (–) is allowed only inside a number or date range ("2025–2026",
  "Rows 1–200").
- Write like a well-made professional tool: clear, natural, concise English. The interface
  states facts and offers actions. It does not advertise itself or talk like an assistant.
  - Not: "Unlock powerful insights from your data with AI!" Instead: "Import a CSV or Excel
    file to start."
  - Not: "I'm here to help! Let's dive into your data." Instead: "Ask about revenue, orders or
    any measure in sales_2026."
- Avoid marketing and AI-promotion words: "unlock", "supercharge", "seamless", "effortless",
  "powerful", "harness", "AI-powered", "smart", "magic", "revolutionary", "next-generation".
- No stacked adjectives, and no exclamation marks except in a genuine warning.
- Headings name the thing or the task ("Quality report", "Choose a sheet"), not a slogan. Avoid
  repetitive heading patterns across screens.
- Buttons are verbs that name the action and its object ("Import file", "Remove 41 rows",
  "Export as CSV"). Never "Submit", "OK" or "Go" for a consequential action.
- Tooltips add information the label can't hold (what a control does, what a term means, why
  something is disabled) in one sentence. A tooltip never repeats its label.
- Errors explain technical causes in plain language: what happened, why, and what to do next
  (§6). Engine, parser and browser errors are translated. The raw message is available under
  "Technical details", never as the headline.
- Complex analyses come with a one-line "what this means" for non-technical users, without
  losing precision.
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

## 11. Design review (required before a milestone is complete)

A milestone is not complete until this review passes on the Pages preview. Record the result in
the milestone report: what was checked, what was found, and what was fixed. Apply it from M1 to
M7, to new screens and to any existing screen the milestone changed.

1. **Visual consistency.** Compare every new or changed screen with the rest of the app in light
   and dark themes. It uses the design tokens (§3) and shared components, with no one-off
   colours, sizes, radii or shadows.
2. **Copy.** Read every user-facing string against §10: no em dashes, no marketing or AI
   self-promotion, clear labels, useful tooltips, errors that say what to do next. Check with a
   search for U+2014 in `src/`, `public/` and `index.html`, then read the strings themselves.
3. **Responsive behaviour and accessibility.** Check at 1440, 1024, 768 and 375 px widths (§9).
   Walk through the screen with the keyboard only (focus visible, logical order, no traps).
   Zero serious or critical axe violations, and contrast within §3.1.
4. **Decoration.** Remove anything decorative that does not help the task (§1 Avoid list).
5. **Interactions.** Every control performs its labelled action, and every state in §6
   (loading, empty, success, error) has been exercised, with automated tests for the main paths.
6. **Generic AI patterns.** Check that none of these have crept in: gradients, glow, sparkles,
   chatbot templates, card grids repeated across sections, or self-promoting copy.
7. **Design system fit.** New features reuse the established components and patterns. Existing
   components are not redesigned without an agreed reason, and an agreed change is applied
   everywhere the component is used.
