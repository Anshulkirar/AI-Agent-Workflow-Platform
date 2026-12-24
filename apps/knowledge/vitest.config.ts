import { defineConfig } from "vitest/config";

// The database tests share one database, and search.test.ts re-applies a migration on it.
export default defineConfig({ test: { fileParallelism: false, testTimeout: 15_000 } });
