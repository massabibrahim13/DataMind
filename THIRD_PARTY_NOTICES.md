# Third-Party Notices

DataMind bundles or vendors the following third-party software and font components.

## Fonts

### IBM Plex Sans (`@fontsource-variable/ibm-plex-sans` 5.3.1)
- Copyright 2019 IBM Corp. All rights reserved.
- Licensed under the SIL Open Font License, Version 1.1 (`OFL-1.1`).
- Fontsource packaging licensed under MIT.

### JetBrains Mono (`@fontsource-variable/jetbrains-mono` 5.3.1)
- Copyright 2020 The JetBrains Mono Project Authors (`https://github.com/JetBrains/JetBrainsMono`).
- Licensed under the SIL Open Font License, Version 1.1 (`OFL-1.1`).
- Fontsource packaging licensed under MIT.

## Core Runtime Dependencies

- `@duckdb/duckdb-wasm` (1.32.0): MIT License.
- `parquet.duckdb_extension.wasm` (DuckDB v1.4.3): MIT License (The DuckDB Authors), self-hosted unmodified binary verified by SHA-256.
- `react` / `react-dom` (19.3.1): MIT License.
- `@tanstack/react-router` (1.171.0): MIT License.
- `radix-ui` (1.8.4), `cn` (0.5.2), `tw-animate-css` (1.5.0), `shadcn/ui` CSS (`src/ui/shadcn-tailwind.css`): MIT License.
- `class-variance-authority` (0.7.1): Apache License 2.0.
- `lucide-react` (1.92.0): ISC License.
- `dexie` (4.4.7): Apache License 2.0.
- `zod` (4.6.7): MIT License.
- `comlink` (4.4.2): Apache License 2.0.
- `hash-wasm` (4.13.0): MIT License.
- `apache-arrow` (17.0.0): Apache License 2.0.
- `xlsx` (SheetJS Community Edition 0.20.3): Apache License 2.0.
- `@tanstack/react-virtual` (3.15.4): MIT License.

## Test Fixtures (Development Only, Not Bundled)

### Apache POI Spreadsheet Test Corpus (`tests/fixtures/data/excel/poi_*`)
- Source: Apache POI (`https://github.com/apache/poi/tree/trunk/test-data/spreadsheet`).
- Copyright The Apache Software Foundation.
- Licensed under the Apache License, Version 2.0 (`Apache-2.0`).
- Used exclusively as Excel-authored `.xls`, `.xlsm`, and encrypted `.xlsx` verification fixtures; never shipped in `dist/`. See `tests/fixtures/data/README.md` for per-file SHA-256 hashes and provenance.
