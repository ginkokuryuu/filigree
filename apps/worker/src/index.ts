import { app } from "./app";
import type { Env } from "./env";

export { WorkspaceObject } from "./workspace/object";

export default {
  fetch: app.fetch,
  // Wrangler requires a queue() handler for the NOTIFY consumer binding; real handling comes later.
  queue(batch: MessageBatch): void {
    batch.ackAll();
  },
} satisfies ExportedHandler<Env>;
