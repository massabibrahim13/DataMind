// Pinned engine identity. `public/sw.js` repeats ENGINE_PACKAGE_VERSION and ENGINE_WASM_PATH because it is not
// bundled. A unit test keeps the two in step.

/** Exact npm version of @duckdb/duckdb-wasm. The npm `latest` tag is a dev build: never install unpinned. */
export const ENGINE_PACKAGE_VERSION = '1.32.0';

/** DuckDB release inside that package. It also names the extension path segment. */
export const DUCKDB_VERSION = 'v1.4.3';

/** Same-origin path the service worker answers with the SRI-checked engine wasm. */
export const ENGINE_WASM_PATH = `/engine/${ENGINE_PACKAGE_VERSION}/duckdb-eh.wasm`;

/**
 * Direct jsDelivr URL, used only when the browser window has no service workers (ADR-019 fallback). It works under
 * the same CSP, but without the SRI check, and the engine status says so.
 */
export const ENGINE_CDN_WASM_URL = `https://cdn.jsdelivr.net/npm/@duckdb/duckdb-wasm@${ENGINE_PACKAGE_VERSION}/dist/duckdb-eh.wasm`;

/** Same-origin repository for the self-hosted, signed parquet extension (ADR-020). */
export const EXTENSION_REPOSITORY_PATH = '/duckdb-ext';

/** Header the service worker sets on engine responses, so a fallthrough to the SPA's index.html is detected. */
export const ENGINE_SOURCE_HEADER = 'X-DataMind-Engine';

/** Header carrying the service worker's reason when the engine download or integrity check fails. */
export const ENGINE_ERROR_HEADER = 'X-DataMind-Engine-Error';
