# DataMind — Data Integrity

| | |
|---|---|
| Status | v0.3: approved with M0-review corrections (full-row checksum, measured import behaviour) |
| Date | 2026-12-15 |
| Scope | How DataMind guarantees that data is never silently lost, altered or misrepresented |

## 1. Invariants (must always hold)

| # | Invariant | How it is enforced |
|---|---|---|
| I1 | Original uploaded bytes are never modified or deleted, except when the user deletes the project or source | Write-once OPFS path. SHA-256 recorded at upload and re-verifiable. No code path writes to `src/*/original` after commit. |
| I2 | Every dataset state the user has seen is an immutable, identifiable version | Versions are append-only. The "head" pointer moves, but versions never change. |
| I3 | Every version can be reproduced from the original file + ImportSpec + ordered steps | Deterministic compile of specs to SQL. A replay check compares row checksums (§5.1). |
| I4 | No row is removed, no value is imputed, and no non-null value becomes null without explicit user approval | Risk classes per step (§6). The approval gate is in the engine API, not just the UI. |
| I5 | Ambiguous interpretations (day/month order, decimal separators, header rows) are never guessed silently | The DetectionReport carries `needsDecision` items. Import is blocked until they are resolved or explicitly defaulted by the user. |
| I6 | Every analytical number shown is traceable to an evidence record that names its version, method, filters and row counts | Tools must return an `EvidenceRecord`. The UI renders evidence-backed values only. |
| I7 | Malformed input is counted and inspectable, never silently discarded | CSV rejects are captured. Cast failures are written to sidecars with the original text. |
| I8 | Metadata and files are never half-committed | Commit protocol (ARCHITECTURE §6): tmp write, then a single Dexie transaction that makes it visible |

## 2. Entities and lineage

```mermaid
erDiagram
  PROJECT ||--o{ SOURCE : contains
  PROJECT ||--o{ DATASET : contains
  SOURCE ||--o{ IMPORT_SPEC : "interpreted by"
  DATASET ||--o{ VERSION : "has (append-only)"
  VERSION ||--o| STEP : "produced by (null for v1)"
  VERSION }o--|| IMPORT_SPEC : "derived via"
  VERSION ||--o{ EVIDENCE : "is cited by"
  DATASET ||--o{ AUDIT_ENTRY : logs
  EVIDENCE }o--o{ ANALYSIS : "pinned in"
  EVIDENCE }o--o{ ANSWER : "cited by"
```

| Entity | Key fields |
|---|---|
| Source | `id`, `projectId`, `fileName`, `byteSize`, `sha256`, `detectedFormat`, `uploadedAt`, `opfsPath` |
| ImportSpec | `id`, `sourceId`, `specVersion`, `format`, `encoding`, `dialect`, `sheet`, `region`, `headerRows`, `columns[] {sourceIndex, originalHeader, name, type, parse{locale, format, nullTokens}, role}`, `decisions[]` |
| Dataset | `id`, `projectId`, `name`, `headVersionId`, `lineage: sourceIds[]` |
| Version | `id`, `datasetId`, `seq` (v1, v2…), `parentVersionId`, `importSpecId`, `stepId?`, `schema`, `rowCount`, `rowChecksum {format, sha256}`, `engine {app, duckdb}`, `materialized`, `opfsPath?`, `sidecarPath?`, `createdAt` |
| Step | `id`, `type`, `params` (Zod-validated), `riskClass`, `impact {rowsBefore, rowsAfter, cellsChanged, nullsIntroduced, failures}`, `approvedAt`, `approvalText` |
| AuditEntry | `id`, `datasetId`, `at`, `action` (import, apply, undo, redo, replay, export, delete, verify), `versionFrom`, `versionTo`, `details` |

## 3. Import guarantees

1. **Original first.** The file is streamed into OPFS and hashed before any parsing.
2. **Magic bytes decide the format:**
   - `PK\x03\x04` means a ZIP container, which covers xlsx, xlsm and ods
   - `D0 CF 11 E0` means an OLE2 container, which covers xls and also encrypted OOXML
   - anything else is treated as text, subject to a heuristic check

   An encrypted (password-protected) OOXML file is reported as such.
3. **Stage everything as text first.** CSV is read with `all_varchar=true`. Excel regions are
   staged as raw text plus cell-type hints. Typing then happens in an explicit projection, so the
   engine's own type inference never coerces values unnoticed.
4. **Typed projection with failure capture.** For each typed column:
   - the value is `TRY_CAST` or `try_strptime` with the declared format
   - rows where the raw value is non-null but the typed value is null are **failures**
   - failures are counted per column, written to the sidecar (`_dm_row_id`, column, raw text),
     and shown in the import report
5. **Row identity.** Two columns are added:
   - `_dm_row_id`: a stable BIGINT, the data-row ordinal in the source. It is derived from the
     single-threaded reader's `rowid`, which kept the source order for all 5M rows in M0. The
     import asserts that it is unique and gap-free.
   - `_dm_src_ref`: a human reference such as `Sheet1!A15` or `line 1043`

   These columns are hidden in the UI, never editable, and preserved by every step.
6. **Header provenance.** The original header text is kept per column, and normalized names are
   unique.
7. **Excel specifics:**
   - Cached formula values are used. A formula cell without a cached value is flagged, not
     recalculated. SheetJS reports such a cell as `t: "e"`, with the formula text and no value
     (measured in M0).
   - Merged header cells are expanded across their span. Merged *data* cells are flagged, never
     forward-filled without a decision.
   - Hidden rows and columns are included but flagged.
   - Date serials are converted by our own code (1900 and 1904 systems, the 1900 leap-year bug),
     not through JS `Date` with a local timezone.
   - VBA is never read (`bookVBA: false`) and never executed.
8. **Text specifics:**
   - BOMs are stripped and recorded.
   - Ragged rows go to DuckDB rejects (`store_rejects`) and are shown with their line numbers and
     error type. This was **verified in M0** (FEASIBILITY §4.3): `MISSING COLUMNS` and
     `TOO MANY COLUMNS` were reported with the raw line.
   - Embedded NUL bytes are rejected with an error.

## 4. Number, date and text semantics

| Topic | Rule |
|---|---|
| Exact decimals | Money-like columns (≤ 4 decimals, currency hints) are typed `DECIMAL(38, s)` so sums are exact. Measurements use `DOUBLE`. The choice is recorded in the ImportSpec. |
| JS boundary | DuckDB `DECIMAL` and `BIGINT` results cross into JS as strings or BigInt, never as lossy `number`. Formatting works from those representations. A unit test covers values above 2^53. |
| Locale | The per-dataset locale (decimal and thousands separators) is stored in the ImportSpec. Ambiguous `1,234` / `1.234` is a `needsDecision` item. |
| Dates | `DATE` and naive `TIMESTAMP` only. No implicit timezone conversion. The UI never parses date strings through `new Date(string)`. Day/month ambiguity (all day values ≤ 12) is a `needsDecision` item. |
| Percentages | `12%` becomes `0.12`, with role `measure.ratio` and percent format. Ratios are never summed. |
| Nulls | Default null tokens (empty, `NA`, `N/A`, `null`, `-`) are applied **only if the user accepts them** in the import preview. They are recorded in the ImportSpec. |
| Text | Whitespace is preserved as imported. Trimming is an explicit (low-risk) cleaning step, not an import side effect. |

## 5. Versioning model

```mermaid
flowchart LR
  O["original.bin<br/>sha256"] -->|"ImportSpec #1"| V1["v1 (import)"]
  V1 -->|"trim_whitespace"| V2["v2"]
  V2 -->|"standardize_categories"| V3["v3"]
  V3 -->|"remove_duplicates ⚠ approved"| V4["v4 = head"]
  V3 -.->|"undo moves head back"| V3
```

- **Append-only.** Applying a step creates `v(n+1)` from the current head.
- **Undo and redo** move the head pointer along the recorded path and write an audit entry.
  Nothing is deleted.
- **Editing or removing a mid-recipe step** creates a new branch. The base version is replayed
  with the edited step list into new versions. The old versions remain until the user prunes
  them.
- **Materialization policy.** Always materialized: v1, the head, and versions pinned by saved
  analyses or dashboards. Others may be dematerialized to save space. They stay recomputable,
  and the metadata and checksum are kept.
- **Two independent checksums.** See §5.1.
  - The **source checksum** is the SHA-256 of the original file's bytes.
  - The **version checksum** is the SHA-256 of a canonical serialization of every row of a version.

### 5.1 Checksums

**Source checksum (`Source.sha256`).**

- SHA-256 over the exact bytes of the uploaded file. It is computed while the file streams into
  OPFS, before any parsing (§3.1).
- It proves the stored original equals what the user selected. It never changes.
- Re-verification reads the OPFS file again.

**Version checksum (`Version.rowChecksum`), format `dm-rowsha256-v1`.** This is SHA-256 over a
canonical, full-row serialization of the version:

```
digest  = SHA-256( header RS row_1 RS row_2 RS … RS row_n )
header  = "dm-rowsha256-v1" US n_columns US name_1 US type_1 US … US name_k US type_k
row_i   = field_1 US field_2 US … US field_k        -- every column, in schema order
field   = "\N"                         if the value is NULL
        | byteLength(text) ":" text    otherwise   (byteLength = UTF-8 byte count)
US = 0x1F, RS = 0x1E; rows are ordered by _dm_row_id ascending
```

The serialization follows these rules:

- **Every column is included,** including `_dm_row_id` and `_dm_src_ref`.
  - `_dm_row_id` must be non-null and unique in every version. The engine asserts this before
    hashing and fails the commit otherwise.
  - So the digest binds each value to its row and to that row's identity.
- **The length prefix makes the encoding unambiguous,** even if a cell contains `0x1F`, `0x1E`
  or the text `\N`. The cell text `\N` encodes as `2:\N`, which differs from a NULL.
- **Canonical text per type** is set explicitly, never by an implicit cast whose output could change
  between engine versions.

  | Type | Canonical text |
  |---|---|
  | Integers | Decimal digits with a leading `-` |
  | `DECIMAL(p,s)` | Fixed `s` decimals |
  | `DOUBLE` | `printf('%.17g')`, with `nan`, `inf` and `-inf` spelled out |
  | `DATE` | `%Y-%m-%d` |
  | `TIMESTAMP` | `%Y-%m-%d %H:%M:%S.%f` |
  | `BOOLEAN` | `true` / `false` |
  | `VARCHAR` | The UTF-8 text as stored |

- **Ordering uses `_dm_row_id`, not physical storage order.** The checksum is therefore stable
  across Parquet re-materialization, replay and workspace import. It changes if any of these
  change:
  - any cell value
  - any row (added, removed, or re-identified)
  - any column (name, type or position)
- **Computing the checksum.** The SQL builds each row's canonical string. It is streamed to the
  worker in Arrow batches and hashed incrementally, using `hash-wasm` SHA-256 in a worker. The full
  table is never held in JS memory.
- **Format version.** The format id is stored with the digest, along with the app and DuckDB
  versions.
  - A golden-vector unit test pins the format: a fixture table covering every type, NULLs,
    separators in text, and non-ASCII text maps to a known digest.
  - A DuckDB upgrade that changes any canonical text fails CI before release, instead of silently
    marking stored versions as unverified.

**Where checksums are used:**

- replay verification (I3)
- undo/redo tests
- workspace import (§11)
- the evidence record's `dataset.rowChecksum`

Measured throughput is in `docs/FEASIBILITY.md` §4.

*Superseded design:* a per-column aggregate hash plus `count(*)` plus a schema hash. It was
rejected in the M0 review for two reasons:

- Order-independent per-column aggregates do not bind values to rows. Swapping two values within
  a column, or moving a value to a different row, leaves the digest unchanged.
- XOR- and sum-style combiners can cancel out, for example with duplicated rows.

## 6. Transformation catalog and risk classes

Every step is a typed object compiled to SQL. There is no free-form code.

| Step | Risk | Approval | Notes |
|---|---|---|---|
| `rename_column` | Low | One-click (undoable) | Original header retained |
| `trim_whitespace(columns)` | Low | One-click | Preview shows the count of changed cells |
| `normalize_case(column, mode)` | Low | One-click | |
| `replace_null_tokens(column, tokens[])` | Medium | Confirm | Turns values into NULL, shown with their count |
| `standardize_categories(column, mapping{from→to})` | Medium | Confirm. **Each fuzzy suggestion is approved individually.** | Exact normalized-key merges are proposed as a group. Fuzzy merges are proposed one by one. |
| `cast_type(column, type, parse)` | Medium | Confirm. Failures listed with their original text. | Option to keep a `col__raw` text copy |
| `parse_dates(column, format)` | Medium | Confirm | Ambiguous formats must be chosen explicitly |
| `split_column` / `merge_columns` | Medium | Confirm | |
| `drop_column(column)` | High | Explicit dialog | Column remains in earlier versions |
| `remove_duplicates(keys?, keep='first by _dm_row_id')` | High | Explicit dialog with duplicate groups preview | Shows the row delta |
| `filter_rows(predicate)` | High | Explicit dialog | Typed predicate only |
| `fill_missing(column, strategy)` | High | Explicit dialog with a warning about analytical bias | Optional indicator column `col__was_missing` |
| `cap_outliers(column, method, bounds)` | High | Explicit dialog | Default advice: flag, don't cap |

- **The engine enforces approvals.** `applyStep` requires an `approval` token when the risk class
  is above Low. That token is created only by the confirmation UI, which shows the impact
  summary. A unit test asserts that high-risk steps without approval are rejected.
- **Batch.** "Apply all low-risk fixes" applies only Low steps. It shows a summary first, and each
  step remains individually undoable.

## 7. Preview and impact reporting

Every step preview shows the following:

- the problem statement (from the profile or issue) and the proposed correction, in plain
  language
- affected columns and rows (count and %), with a sample of changed rows shown as before → after
  with `_dm_src_ref`
- before/after statistics per affected column (nulls, distinct values, min/max/mean, top
  categories)
- the row count delta, and how many nulls were introduced or removed
- for casts: the failure count and failure examples with the original text

## 8. Audit log

Append-only and stored per dataset. It is exported with the workspace. It is shown in the
Cleaning Studio's History panel and in reports. Entries are never edited. Pruning versions
records a `prune` entry.

## 9. Evidence record (contract shared by the engine, agent, dashboards and reports)

```ts
type EvidenceRecord = {
  id: string;                       // ev_<ULID>
  schemaVersion: 1;
  kind: 'profile'|'aggregate'|'comparison'|'contribution'|'trend'|'distribution'
      | 'correlation'|'outliers'|'quality'|'model'|'forecast'|'scenario';
  dataset: { datasetId: string; versionId: string; versionSeq: number;
             rowChecksum: string; sourceFileName: string; sourceSha256: string };
  spec: unknown;                    // the typed QuerySpec / ToolCall args that produced it
  sql?: string;                     // compiled read-only SQL, for display
  columns: string[];
  filters: FilterSpec[];
  assumptions: string[];            // e.g. "Week starts Monday", "Partial month excluded"
  method: { name: string; version: string; params: Record<string, unknown>; library?: string };
  rowCounts: { datasetRows: number; afterFilters: number; used: number;
               excludedNulls: Record<string, number> };
  result: { shape: 'scalar'|'table'|'series'; data: unknown; truncated: boolean };
  diagnostics: { warnings: string[]; sampleSizeOk: boolean; pValue?: number; ci?: [number, number] };
  createdAt: string; engine: { app: string; duckdb: string };
};
```

Evidence is immutable. If the dataset head moves, old evidence still points to its version, and
the UI labels it as "computed on v3 (current: v5)".

## 10. Dataset replacement and comparison (FR-VER, later milestone)

1. The user uploads a newer file into an existing dataset. It becomes a new Source in the
   dataset's lineage. The old source and versions remain.
2. The previous ImportSpec is re-applied with column matching. Exact names match first, then
   normalized names, then type and value similarity. Each non-exact match needs user
   confirmation.
3. The recipe is replayed step by step. Steps that reference missing columns, or whose impact
   deviates sharply (for example, a step that removed 5 duplicates now removes 5,000), are paused
   for review.
4. A comparison report covers:
   - schema diff (added, removed, renamed, retyped)
   - row counts
   - KPI deltas for metrics used in saved dashboards
   - distribution shifts (PSI or KS per numeric column, top-category changes)
   - new or resolved quality issues

## 11. Workspace export and import

A single `.datamind` file (ZIP, created with fflate) with this layout:

```
manifest.json         { format: "datamind-workspace", formatVersion, appVersion, createdAt,
                        projects[], files[{path, sha256, bytes}], dbSchemaVersion }
metadata/*.json       IndexedDB tables (projects, sources, specs, datasets, versions, steps,
                        audit, evidence, analyses, dashboards, conversations, reports)
originals/<sourceId>  original bytes
versions/<id>.parquet materialized versions (optional: "compact export" omits them;
                        they are recomputed on import and verified by checksum)
```

**Import.** The app:

1. checks the size limits
2. validates the manifest schema
3. checks every file's SHA-256
4. migrates spec versions with pure functions
5. writes data under new ids, or the same ids after a conflict prompt
6. verifies each version's checksum, by recomputing it if needed

Nothing in the file is executed.

## 12. Failure handling

| Failure | Behaviour |
|---|---|
| Quota exceeded during write | Abort the write, delete tmp, keep the prior state, and show a storage dialog (usage breakdown, export, delete options). The real quota cannot be read in advance: Chromium's `estimate()` reports a static `usage + 10 GiB` (measured). So every write path handles `QuotaExceededError`, rather than pre-checking. |
| Storage evicted or cleared | On load, metadata without files (or files without metadata) is detected and the affected items are listed. Recovery means importing a workspace export. |
| Worker crash (OOM) | The engine is restarted and the operation is marked failed with the reason. No partial versions exist because of the commit protocol. |
| Tab closed mid-operation | The job is marked `interrupted` on next load, tmp is swept, and the user is offered a re-run |
| Checksum mismatch on verify | The version is marked `unverified`, the user is warned, and replay from the original is offered |
