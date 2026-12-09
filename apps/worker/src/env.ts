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
}
