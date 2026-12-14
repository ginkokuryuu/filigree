import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// apps/worker has its own vitest.config.ts (workers pool).
export default defineConfig({
  test: {
    passWithNoTests: true,
    projects: [
      "apps/worker/vitest.config.ts",
      {
        // The CPU-timing tests (Task 2.5): wall time stands for CPU time only on an otherwise idle machine, so they
        // run in a group of their own, after every other project has finished (`sequence.groupOrder`).
        extends: "apps/worker/vitest.config.ts",
        // Named *.timing.ts, so the worker project's default include leaves them out. One file at a time: timing
        // files run side by side slow each other down (Task 3.6: search.timing.ts's 5,000-issue load pushed
        // bulk-cpu.timing.ts over its line), so they must not compete for the CPU.
        test: { name: "worker-cpu", include: ["test/**/*.timing.ts"], sequence: { groupOrder: 1 }, fileParallelism: false },
      },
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
        // The client compiler's 10,000-issue timing (Task 3.3) needs an otherwise idle machine too: under the
        // full suite's load the same filter ran 3x slower. The query tests take about two seconds, so the whole
        // project runs last, after the CPU-timing group.
        test: { name: "query", root: "packages/query", sequence: { groupOrder: 2 } },
      },
      {
        // Unit tests only: the Playwright specs in apps/web/e2e run through `pnpm e2e`.
        // `@/` is apps/web/src, as in apps/web/vite.config.ts.
        resolve: { alias: { "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)) } },
        test: {
          name: "web",
          root: "apps/web",
          environment: "jsdom",
          // Node 25+ has its own `localStorage`, which warns when read without --localstorage-file; jsdom gives the
          // tests theirs. Switching Node's off removes the warning, not a storage the tests use.
          execArgv: ["--no-experimental-webstorage"],
          include: ["src/**/*.test.{ts,tsx}"],
          passWithNoTests: true,
        },
      },
    ],
  },
});
