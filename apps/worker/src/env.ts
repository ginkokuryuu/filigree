import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { BulkEditWorkflowParams } from "./jobs/bulk-edit";
import type { ImportWorkflowParams } from "./jobs/import/workflow";
import type { ProjectObject } from "./project/object";
import type { QuotaObject } from "./quota/object";
import type { WorkspaceObject } from "./workspace/object";

// Bindings declared in wrangler.jsonc. The generated worker-configuration.d.ts
// (pnpm cf-typegen) types them loosely; this is the strongly-typed source of truth.
export interface Env {
  WORKSPACE: DurableObjectNamespace<WorkspaceObject>;
  // Dedicated per-project Durable Objects created when a workspace passes `planLimits()`'s threshold (Task 4.3).
  PROJECT: DurableObjectNamespace<ProjectObject>;
  // Plan tier ("free" by default, or "paid" set as a dashboard var — never in wrangler.jsonc).
  PLAN?: string;
  // Task 4.5: Jira / YouTrack / Filigree import Workflow (optional in local unit tests).
  IMPORT_WORKFLOW?: Workflow<ImportWorkflowParams>;
  // Task 4.6: Bulk edit Workflow (optional in local unit tests).
  BULK_EDIT_WORKFLOW?: Workflow<BulkEditWorkflowParams>;
  // The deployment's one quota object (Task 2.3): exact counters behind the attachment caps.
  QUOTA: DurableObjectNamespace<QuotaObject>;
  DB: D1Database;
  // R2 is optional (Global Constraints, decision 0006) and reached only through this binding: the default
  // wrangler.jsonc declares none, and attachments and uploaded avatars are off without it. `env.staging`
  // binds `filigree-staging-files` and `env.local` (wrangler dev, e2e) a local bucket.
  FILES?: R2Bucket;
  // Attachment limits (vars, config/attachments.ts): each lowers the constant of the same name, never
  // raises it; 0 switches that path off.
  MAX_FILE_BYTES?: string;
  STORAGE_CAP_BYTES?: string;
  MONTHLY_UPLOADS?: string;
  MONTHLY_DOWNLOADS?: string;
  USER_UPLOADS_PER_HOUR?: string;
  DEPLOYMENT_UPLOADS_PER_DAY?: string;
  CONFIG: KVNamespace;
  // The OAuth provider's storage (Task 3.9): clients, grants and token hashes. KV Free: 1,000 writes, deletes and
  // lists a day each, so registrations are capped (oauth/registration.ts).
  OAUTH_KV: KVNamespace;
  // The OAuth helpers, put on the env by the provider for the requests it hands to Hono (oauth/provider.ts).
  // Absent when Hono is called directly (tests calling `app.fetch`), so the routes that use it check.
  OAUTH_PROVIDER?: OAuthHelpers;
  // Dynamic client registrations a day (var): lowers the default 50, clamped at 200 (oauth/registration.ts).
  DCR_PER_DAY?: string;
  // Client-error points (routes/client-errors.ts, Task 2.9).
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
  // "1" writes a route mark per invocation (route-mark.ts); set only under env.staging.
  TRACE_ROUTES?: string;
}
