import { defineConfig } from 'vitest/config';

// Each file creates its own database and Redis prefix, so files can safely run in parallel.
export default defineConfig({ test: { testTimeout: 30_000, hookTimeout: 30_000, maxWorkers: 5 } });
