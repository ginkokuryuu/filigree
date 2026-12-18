// GET /api/w/:workspaceId/sync: the sync WebSocket upgrade, forwarded to the workspace object.
// Also the authorization shared with the snapshot route: the expected user, D1 membership, then forwarding
// with the actor header.
import { EXPECTED_USER_HEADER, EXPECTED_USER_PARAM, PROTOCOL_HEADER, PROTOCOL_VERSION, workspaceObjectName } from "@filigree/sync";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { hostStub, isWorkspaceObject, workspaceHealth } from "../workspace/cross-project";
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

/**
 * 426 unless the request carries the current `PROTOCOL_VERSION` in `PROTOCOL_HEADER` (the snapshot and
 * the notification list): a client still running an older bundle after a deploy would fail to parse the
 * answer, so it is told to reload. First, so a stale client costs no D1 read.
 */
export const requireProtocol: MiddlewareHandler = async (c, next) => {
  if (c.req.header(PROTOCOL_HEADER) !== String(PROTOCOL_VERSION)) return c.json({ error: "update_required" }, 426);
  await next();
};

/**
 * 401 when the client names the user it expects (`EXPECTED_USER_HEADER`, or `EXPECTED_USER_PARAM` on the
 * upgrade) and that is not the session's user: its local store belongs to someone else, so it must not
 * sync under this session (the client treats the 401 as 4401). Nothing named: nothing checked. Runs
 * after `requireSession`.
 */
export const requireExpectedUser: MiddlewareHandler<WorkspaceRoute> = async (c, next) => {
  const expected = c.req.header(EXPECTED_USER_HEADER) ?? c.req.query(EXPECTED_USER_PARAM);
  if (expected !== undefined && expected !== c.get("user").id) return c.json({ error: "wrong_user" }, 401);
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
export function forwardToWorkspace(c: Context<WorkspaceRoute>): Response | Promise<Response> {
  const workspaceId = c.req.param("workspaceId")!;
  const object = c.req.query("object") ?? workspaceObjectName(workspaceId);
  if (!isWorkspaceObject(workspaceId, object)) return c.json({ error: "bad_object" }, 400);
  const headers = new Headers(c.req.raw.headers);
  const actor: ActorHeader = {
    userId: c.get("user").id,
    sessionExpiresAt: c.get("sessionExpiresAt"),
    sessionId: c.get("sessionId"),
  };
  headers.set(ACTOR_HEADER, JSON.stringify(actor));
  headers.delete("cookie");
  return hostStub(c.env, workspaceId, object).fetch(new Request(c.req.raw, { headers }));
}

syncRoutes.get("/:workspaceId/sync", requireOwnOrigin, requireSession, requireExpectedUser, requireWorkspaceMembership, (c) => {
  if (c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.json({ error: "expected_websocket" }, 426);
  return forwardToWorkspace(c);
});

/** Task 4.8: workspace schema version and issue count across every host (upgrade health check). */
syncRoutes.get("/:workspaceId/health", requireSession, requireWorkspaceMembership, async (c) => {
  const health = await workspaceHealth(c.env, c.req.param("workspaceId"));
  return c.json(health);
});
