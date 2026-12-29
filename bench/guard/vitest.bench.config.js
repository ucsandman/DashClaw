// Runs only the old-system benchmark harness; started by scripts/guard-bench.mjs.
import { defineConfig } from 'vitest/config';
import path from 'node:path';

const root = path.resolve(__dirname, '../..');

export default defineConfig({
  root,
  test: { environment: 'node', include: ['bench/guard/old-system.bench.ts'], globals: false },
  resolve: { alias: { '@': path.join(root, 'app') } },
});
