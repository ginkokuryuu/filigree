import { defineConfig } from "vitest/config";

// apps/worker has its own vitest.config.ts (workers pool). Later tasks add apps/web.
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      "apps/worker/vitest.config.ts",
      {
        test: { name: "seed", root: "tools/seed", passWithNoTests: true },
      },
      {
        // Root scripts/ (CI tools such as the CPU budget gate).
        test: { name: "scripts", root: "scripts", passWithNoTests: true },
      },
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
