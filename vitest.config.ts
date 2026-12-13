import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// apps/worker has its own vitest.config.ts (workers pool).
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
      {
        // Unit tests only: the Playwright specs in apps/web/e2e run through `pnpm e2e`.
        // `@/` is apps/web/src, as in apps/web/vite.config.ts.
        resolve: { alias: { "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)) } },
        test: {
          name: "web",
          root: "apps/web",
          environment: "jsdom",
          include: ["src/**/*.test.{ts,tsx}"],
          passWithNoTests: true,
        },
      },
    ],
  },
});
