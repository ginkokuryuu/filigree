// GET /api/w/:workspaceId/notifications?cursor=: one page of the signed-in user's notifications (Task 2.4),
// newest first, 50 at most, without projects they can no longer see, and their unread count. Per-user
// rows, so they never go through the shared snapshot. The client asks for the first page when it goes
// live and for older pages on scroll, never on a navigation; new rows arrive in the socket's push.
//
// No Origin check, as for the snapshot: a same-origin GET that only reads.
import { Hono } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { requireExpectedUser, requireProtocol, requireWorkspaceMembership } from "./sync";

export const notificationRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

notificationRoutes.get(
  "/:workspaceId/notifications",
  requireProtocol,
  requireSession,
  requireExpectedUser,
  requireWorkspaceMembership,
  async (c) => {
    const cursor = c.req.query("cursor") ?? null;
    const page = await workspaceStub(c.env, c.req.param("workspaceId")).listNotifications(c.get("user").id, cursor);
    if ("error" in page) return c.json({ error: page.error }, page.error === "forbidden" ? 403 : 400);
    return c.json(page);
  },
);
