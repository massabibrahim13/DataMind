// M0 feasibility harness build config (throwaway experiment code, not the application).
import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const page = (name) => fileURLToPath(new URL(`./${name}.html`, import.meta.url));

export default defineConfig({
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 10000,
    rolldownOptions: {
      input: {
        index: page('index'),
        duckdb: page('duckdb'),
        excel: page('excel'),
        storage: page('storage'),
        webgpu: page('webgpu'),
        webllm: page('webllm'),
      },
    },
  },
  worker: { format: 'es' },
});
