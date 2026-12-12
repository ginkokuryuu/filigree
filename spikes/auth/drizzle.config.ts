import { defineConfig } from "drizzle-kit";

// Generates migrations/0000_*.sql from the Better Auth schema that `pnpm auth:generate` wrote to src/schema.ts.
export default defineConfig({
  dialect: "sqlite",
  schema: "./src/schema.ts",
  out: "./migrations",
});
