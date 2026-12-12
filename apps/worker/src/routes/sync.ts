// GET /api/w/:workspaceId/sync: the sync WebSocket upgrade, forwarded to the workspace object.
import { Hono, type MiddlewareHandler } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { ACTOR_HEADER, type ActorHeader } from "../workspace/hub";

export const syncRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/**
 * The upgrade's `Origin` must equal the request's own origin, checked before anything else. The
 * /api/* origin middleware skips GETs, and a browser sends cookies on a cross-site WebSocket upgrade.
 */
const requireOwnOrigin: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header("origin");
  if (!origin || origin !== new URL(c.req.url).origin) return c.json({ error: "forbidden_origin" }, 403);
  await next();
};

syncRoutes.get("/:workspaceId/sync", requireOwnOrigin, requireSession, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const user = c.get("user");
  const member = await c.env.DB.prepare("SELECT 1 AS x FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
    .bind(workspaceId, user.id)
    .first();
  if (!member) return c.json({ error: "forbidden" }, 403);
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "expected_websocket" }, 426);

  // The Worker always sets the actor header, overwriting any the client sent; the object trusts only this one.
  const headers = new Headers(c.req.raw.headers);
  const actor: ActorHeader = { userId: user.id, sessionExpiresAt: c.get("sessionExpiresAt") };
  headers.set(ACTOR_HEADER, JSON.stringify(actor));
  headers.delete("cookie");
  return workspaceStub(c.env, workspaceId).fetch(new Request(c.req.raw, { headers }));
});
