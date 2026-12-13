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
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], channel: "chromium" } }],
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
