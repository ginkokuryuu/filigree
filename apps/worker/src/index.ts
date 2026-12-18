import type { Env } from "./env";
import { runHousekeeping } from "./jobs/housekeeping";
import { serve } from "./oauth/provider";
import { IsolateStart, markRoute } from "./route-mark";

export { BulkEditWorkflow } from "./jobs/bulk-edit";
export { ImportWorkflow } from "./jobs/import/workflow";
export { ProjectObject } from "./project/object";
export { QuotaObject } from "./quota/object";
export { WorkspaceObject } from "./workspace/object";

const scheduledStart = new IsolateStart();

// A plain object so `scheduled` (Task 4.2) sits beside `fetch` (an OAuthProvider instance has none). `fetch`
// goes through the OAuth provider of the request's origin (oauth/provider.ts), which serves /token, /register,
// the /.well-known/ metadata and /mcp, and hands everything else to the Hono app.
// No queue() handler: notifications are written by the object that commits the edit (Task 2.4), and
// the deployment declares no Queue.
export default {
  fetch: (request, env, ctx) => serve(request, env, ctx),
  scheduled: (_controller, env, ctx) => {
    markRoute(env, "cron scheduled", scheduledStart.next());
    ctx.waitUntil(runHousekeeping(env));
  },
} satisfies ExportedHandler<Env>;
