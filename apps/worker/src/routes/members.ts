// DELETE /api/w/:workspaceId/members/:userId: removes a member. Through HTTP, never the socket: the D1
// membership row must go before the object applies `member.remove`, which the socket's synchronous commit
// path cannot do (`clientTransaction` refuses the op there).
import type { RejectCode } from "@filigree/sync";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { requireWorkspaceMembership } from "./sync";

type MemberRoute = { Bindings: Env; Variables: SessionVariables };

export const memberRoutes = new Hono<MemberRoute>();

/** The HTTP status of a reject code. */
export const REJECT_STATUS: Record<RejectCode, ContentfulStatusCode> = {
  forbidden: 403,
  invalid: 400,
  not_found: 404,
  conflict: 409,
  rate_limited: 429,
  internal: 500,
};

const refuse = (c: Context<MemberRoute>, code: RejectCode, message: string) => c.json({ error: code, message }, REJECT_STATUS[code]);

/**
 * The order (decision 0004): the object's dry run (`checkRemoval`: permission, the target is a member,
 * the last owner), then the D1 membership delete, then `member.remove` through `submit`. The D1 row
 * goes first so a removal fails closed for new connections (the reverse of an invite's order); if the
 * transaction is then rejected (something changed after the dry run), the row is put back.
 */
memberRoutes.delete("/:workspaceId/members/:userId", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const target = c.req.param("userId");
  const actor = c.get("user").id;
  const stub = workspaceStub(c.env, workspaceId);

  const verdict = await stub.checkRemoval(actor, target);
  if (!verdict.ok) return refuse(c, verdict.code, verdict.message);

  const db = c.env.DB;
  const deleted = await db
    .prepare("DELETE FROM workspace_memberships WHERE workspace_id = ? AND user_id = ? RETURNING user_id")
    .bind(workspaceId, target)
    .first();
  const restore = async () => {
    if (deleted === null) return;
    await db
      .prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .bind(workspaceId, target)
      .run();
  };

  let result: Awaited<ReturnType<typeof stub.submit>>;
  try {
    result = await stub.submit(
      { userId: actor, via: null },
      { id: crypto.randomUUID(), projectId: null, ops: [{ kind: "member.remove", userId: target }] },
    );
  } catch (e) {
    console.error("filigree: member removal failed", workspaceId, e);
    await restore();
    return refuse(c, "internal", "internal error");
  }
  if (!result.ok) {
    await restore();
    return refuse(c, result.code, result.message);
  }
  return c.json({ ok: true });
});
