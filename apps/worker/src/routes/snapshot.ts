// GET /api/w/:workspaceId/snapshot?cursor=&projects=: one page of the first-load snapshot. The object
// builds and serialises the page; the Worker passes its `Response` through (decision 0002), so most of
// the Worker's 10 ms stays free for `requireSession` and routing.
//
// No Origin check, unlike the sync upgrade: browsers send no `Origin` on a same-origin GET `fetch`, the
// route only reads, and the `SameSite=Lax` session cookie is not sent on cross-site subresource requests.
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";
import { Hono, type MiddlewareHandler } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { forwardToWorkspace, requireExpectedUser, requireWorkspaceMembership } from "./sync";

export const snapshotRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/**
 * 426 unless the request carries the current `PROTOCOL_VERSION` in `PROTOCOL_HEADER`: a client still
 * running an older bundle after a deploy would fail to parse the page, so it is told to reload. First,
 * so a stale client costs no D1 read.
 */
const requireProtocol: MiddlewareHandler = async (c, next) => {
  if (c.req.header(PROTOCOL_HEADER) !== String(PROTOCOL_VERSION)) return c.json({ error: "update_required" }, 426);
  await next();
};

snapshotRoutes.get("/:workspaceId/snapshot", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, (c) =>
  forwardToWorkspace(c),
);
