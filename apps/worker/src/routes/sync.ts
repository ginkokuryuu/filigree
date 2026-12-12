// GET /api/w/:workspaceId/sync: the sync WebSocket upgrade, forwarded to the workspace object.
// Also the authorization shared with the snapshot route: D1 membership, then forwarding with the actor header.
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { ACTOR_HEADER, type ActorHeader } from "../workspace/hub";

type WorkspaceRoute = { Bindings: Env; Variables: SessionVariables };

export const syncRoutes = new Hono<WorkspaceRoute>();

/**
 * The upgrade's `Origin` must equal the request's own origin, checked before anything else. The
 * /api/* origin middleware skips GETs, and a browser sends cookies on a cross-site WebSocket upgrade.
 */
const requireOwnOrigin: MiddlewareHandler = async (c, next) => {
  const origin = c.req.header("origin");
  if (!origin || origin !== new URL(c.req.url).origin) return c.json({ error: "forbidden_origin" }, 403);
  await next();
};

/** 403 unless the session's user has a D1 `workspace_memberships` row for `:workspaceId`. Runs after `requireSession`. */
export const requireWorkspaceMembership: MiddlewareHandler<WorkspaceRoute> = async (c, next) => {
  const member = await c.env.DB.prepare("SELECT 1 AS x FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
    .bind(c.req.param("workspaceId"), c.get("user").id)
    .first();
  if (!member) return c.json({ error: "forbidden" }, 403);
  await next();
};

/**
 * Forwards the request to the workspace object and returns its `Response` as is. The Worker always
 * sets the actor header, overwriting any the client sent; the object trusts only this one.
 */
export function forwardToWorkspace(c: Context<WorkspaceRoute>): Promise<Response> {
  const headers = new Headers(c.req.raw.headers);
  const actor: ActorHeader = { userId: c.get("user").id, sessionExpiresAt: c.get("sessionExpiresAt") };
  headers.set(ACTOR_HEADER, JSON.stringify(actor));
  headers.delete("cookie");
  return workspaceStub(c.env, c.req.param("workspaceId")!).fetch(new Request(c.req.raw, { headers }));
}

syncRoutes.get("/:workspaceId/sync", requireOwnOrigin, requireSession, requireWorkspaceMembership, (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "expected_websocket" }, 426);
  return forwardToWorkspace(c);
});
