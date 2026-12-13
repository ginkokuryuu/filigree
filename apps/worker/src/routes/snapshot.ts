// GET /api/w/:workspaceId/snapshot?cursor=&projects=: one page of the first-load snapshot. The object
// builds and serialises the page; the Worker passes its `Response` through (decision 0002), so most of
// the Worker's 10 ms stays free for `requireSession` and routing.
//
// No Origin check, unlike the sync upgrade: browsers send no `Origin` on a same-origin GET `fetch`, the
// route only reads, and the `SameSite=Lax` session cookie is not sent on cross-site subresource requests.
import { Hono } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { forwardToWorkspace, requireExpectedUser, requireProtocol, requireWorkspaceMembership } from "./sync";

export const snapshotRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

snapshotRoutes.get("/:workspaceId/snapshot", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, (c) =>
  forwardToWorkspace(c),
);
