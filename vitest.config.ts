import { defineConfig } from "vitest/config";

// apps/worker has its own vitest.config.ts (workers pool). Later tasks add apps/web and tools/seed.
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      "apps/worker/vitest.config.ts",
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
