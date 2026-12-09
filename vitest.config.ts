import { defineConfig } from "vitest/config";

// Later tasks add apps/worker (own vitest.config.ts, workers pool), apps/web and tools/seed.
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      {
        test: { name: "domain", root: "packages/domain", passWithNoTests: true },
      },
      {
        test: { name: "sync", root: "packages/sync", passWithNoTests: true },
      },
      {
        test: { name: "query", root: "packages/query", passWithNoTests: true },
      },
    ],
  },
});
