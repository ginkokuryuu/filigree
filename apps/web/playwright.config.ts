import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

// The dev-endpoint key (routes/dev.ts): random per run unless already set. The test workers inherit
// it through the environment, and e2e/fixtures.ts sends it as `x-filigree-dev-key`. It is put into
// the command here, not by the shell, so this works on Windows too.
process.env.DEV_ENDPOINTS_KEY ||= randomBytes(32).toString("hex");
const devKey = process.env.DEV_ENDPOINTS_KEY;

const worker = "pnpm --filter @filigree/worker exec wrangler";
// `env.local` (wrangler.jsonc): the top-level config plus a local R2 bucket, so the e2e tests run with
// attachments and avatar uploads on. Migrations are applied under the same --env, to the same local D1.
const local = "--env local";

/** How many times the perf spec runs: `PERF_REPEAT` (CI sets it to measure the spread), else once. */
function perfRepeat(): number {
  const n = Number(process.env.PERF_REPEAT ?? "1");
  if (!Number.isInteger(n) || n < 1) throw new Error(`PERF_REPEAT must be a whole number from 1, not "${process.env.PERF_REPEAT}"`);
  return n;
}

export default defineConfig({
  testDir: "e2e",
  // Loads the perf seed (10,000 issues) once, after the web server is up (Task 2.5).
  globalSetup: "./e2e/global-setup.ts",
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["github"], ["html", { open: "never" }]] : "list",
  retries: process.env.CI ? 1 : 0,
  use: { baseURL: "http://localhost:8787", trace: "on-first-retry" },
  // Chromium only: the session cookie is `__Host-` and so `Secure`, which Chromium accepts on
  // http://localhost and WebKit does not.
  // channel "chromium" needs the full browser: CI must run `playwright install --with-deps chromium`.
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chromium" }, testIgnore: ["perf.spec.ts", "perf-trash.spec.ts"] },
    // The click-to-page budgets (Task 2.8): alone on the machine (after every other spec, one worker), never retried
    // (a retry would be a second chance at the gate), and run `PERF_REPEAT` times (default 1) to see the spread.
    {
      name: "perf",
      use: { ...devices["Desktop Chrome"], channel: "chromium" },
      // perf-trash.spec.ts: the Trash timed as a list page with 300 deleted issues (Task 3.8). search.spec.ts: its
      // Gate 3 frame test and phone prewarm measurement only (its other tests skip themselves here, Task 3.7).
      testMatch: ["perf.spec.ts", "perf-trash.spec.ts", "search.spec.ts"],
      dependencies: ["chromium"],
      workers: 1,
      retries: 0,
      repeatEach: perfRepeat(),
    },
  ],
  webServer: {
    command: [
      "pnpm --filter @filigree/web build",
      `${worker} d1 migrations apply DB --local ${local}`,
      `${worker} dev --port 8787 ${local} --var DEV_ENDPOINTS_KEY:${devKey}`,
    ].join(" && "),
    cwd: repoRoot,
    url: "http://localhost:8787/api/health",
    // Never reuse a server started earlier: it would hold another dev key.
    reuseExistingServer: false,
    timeout: 120_000,
    gracefulShutdown: { signal: "SIGTERM", timeout: 5000 },
  },
});
