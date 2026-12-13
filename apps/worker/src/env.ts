import type { WorkspaceObject } from "./workspace/object";

// Bindings declared in wrangler.jsonc. The generated worker-configuration.d.ts
// (pnpm cf-typegen) types them loosely; this is the strongly-typed source of truth.
export interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
  DB: D1Database;
  // Absent on staging (no R2 subscription); present locally and wherever R2 is enabled.
  FILES?: R2Bucket;
  NOTIFY: Queue;
  CONFIG: KVNamespace;
  OAUTH_KV: KVNamespace;
  METRICS: AnalyticsEngineDataset;
  ASSETS: Fetcher;
  // OAuth apps (secrets). A provider is offered only when both its client ID and secret are set.
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  // Sign-up allowlist (vars), each comma-separated. Both unset or empty: sign-up is open.
  ALLOWED_EMAIL_DOMAINS?: string;
  ALLOWED_EMAILS?: string;
  // "development" (the default wrangler.jsonc var, which a self-hosted deploy gets), "staging" or "production".
  ENVIRONMENT: string;
  // Secret that switches /api/dev/* on (never in wrangler.jsonc); see routes/dev.ts.
  DEV_ENDPOINTS_KEY?: string;
  // "1" writes a route mark per invocation for the Tail Worker (tail/trace.ts); set only under env.staging.
  TRACE_ROUTES?: string;
}
