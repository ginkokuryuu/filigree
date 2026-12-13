import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const root = path.dirname(fileURLToPath(import.meta.url));

// wrangler.jsonc serves ../web/dist as static assets; that directory only exists
// after a web build, so make sure it exists for a fresh clone (it is gitignored).
mkdirSync(path.join(root, "../web/dist"), { recursive: true });

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrations = await readD1Migrations(path.join(root, "migrations"));
      return {
        wrangler: { configPath: path.join(root, "wrangler.jsonc") },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Fake OAuth app credentials: the providers are mocked (test/oauth-mock.ts), so these only need
            // to be present. Never put real secrets here.
            GOOGLE_CLIENT_ID: "test-google-client-id",
            GOOGLE_CLIENT_SECRET: "test-google-client-secret",
            GITHUB_CLIENT_ID: "test-github-client-id",
            GITHUB_CLIENT_SECRET: "test-github-client-secret",
            // Route marks on, as on staging, so test/tail.test.ts sees the workspace object's marks.
            TRACE_ROUTES: "1",
          },
          // wrangler.jsonc's top level declares no R2 (Global Constraints: R2 is optional); the tests bind it on
          // Miniflare's local R2. A test of a deployment without it passes an env with `FILES: undefined` to
          // `app.fetch` instead of a second pool.
          r2Buckets: ["FILES"],
        },
      };
    }),
  ],
  test: {
    name: "worker",
    root,
    setupFiles: ["./test/setup.ts"],
  },
});
