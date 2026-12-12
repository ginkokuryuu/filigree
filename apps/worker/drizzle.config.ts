import { defineConfig } from "drizzle-kit";

// `pnpm --filter @filigree/worker db:generate` writes SQL into migrations/, which wrangler applies to D1.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/db/schema.ts",
  out: "./migrations",
});
