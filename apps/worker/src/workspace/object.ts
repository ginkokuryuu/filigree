import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { migrate } from "./migrate";
import { WORKSPACE_MIGRATIONS } from "./schema";

export class WorkspaceObject extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, WORKSPACE_MIGRATIONS);
    });
  }
}
