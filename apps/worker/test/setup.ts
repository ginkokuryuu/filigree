import { env } from "cloudflare:workers";
import { applyD1Migrations } from "cloudflare:test";

// No-op while apps/worker/migrations is empty.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
