import { app } from "./app";
import type { Env } from "./env";

export { QuotaObject } from "./quota/object";
export { WorkspaceObject } from "./workspace/object";

// No queue() handler: notifications are written by the object that commits the edit (Task 2.4), and
// the deployment declares no Queue.
export default {
  fetch: app.fetch,
} satisfies ExportedHandler<Env>;
