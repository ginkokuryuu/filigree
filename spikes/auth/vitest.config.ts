import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

// Runs the linking tests in workerd (the Workers runtime) against a local D1 with the spike's migrations.
// Google and GitHub are mocked in the test by replacing globalThis.fetch (test/oauth-mock.ts).
export default defineConfig({
  plugins: [
    cloudflareTest(async () => ({
      wrangler: { configPath: path.join(root, "wrangler.jsonc") },
      miniflare: {
        bindings: {
          TEST_MIGRATIONS: await readD1Migrations(path.join(root, "migrations")),
          BETTER_AUTH_SECRET: "test-secret-test-secret-test-secret-0123",
          GOOGLE_CLIENT_ID: "google-test-client",
          GOOGLE_CLIENT_SECRET: "google-test-secret",
          GITHUB_CLIENT_ID: "github-test-client",
          GITHUB_CLIENT_SECRET: "github-test-secret",
        },
      },
    })),
  ],
  test: { root, setupFiles: ["./test/setup.ts"] },
});
