import type { Env } from "./env";
import { serve } from "./oauth/provider";

export { QuotaObject } from "./quota/object";
export { WorkspaceObject } from "./workspace/object";

// A plain object, so Task 4.2 can add `scheduled` beside `fetch` (an OAuthProvider instance has none). `fetch`
// goes through the OAuth provider of the request's origin (oauth/provider.ts), which serves /token, /register,
// the /.well-known/ metadata and /mcp, and hands everything else to the Hono app.
// No queue() handler: notifications are written by the object that commits the edit (Task 2.4), and
// the deployment declares no Queue.
export default {
  fetch: (request, env, ctx) => serve(request, env, ctx),
} satisfies ExportedHandler<Env>;
