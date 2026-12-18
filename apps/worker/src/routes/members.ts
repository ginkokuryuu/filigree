// DELETE /api/w/:workspaceId/members/:userId[?invites=keep]: removes a member. Through HTTP, never the socket: the D1
// membership row must go before the object applies `member.remove`, which the socket's synchronous commit
// path cannot do (`clientTransaction` refuses the op there).
import type { RejectCode } from "@filigree/sync";
import { Hono, type Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { requireSession, type SessionVariables } from "../auth/session";
import { revokeInvitesBy, revokeOpenInvites } from "../db/invites";
import type { Env } from "../env";
import { txLog } from "../log";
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
  moved: 409,
  internal: 500,
};

const refuse = (c: Context<MemberRoute>, code: RejectCode, message: string) => c.json({ error: code, message }, REJECT_STATUS[code]);

/**
 * The order (decision 0004): the object's dry run (`checkRemoval`: permission, the target is a member,
 * the last owner), then the D1 membership delete, then `member.remove` through `submit`. The D1 row
 * goes first so a removal fails closed for new connections (the reverse of an invite's order), and the
 * invite links the target made are revoked in the same D1 batch, so none of them can readmit them. By default
 * every other open link of the workspace is revoked in that batch too, so the removed member cannot rejoin
 * through another admin's link; `?invites=keep` keeps those (Settings asks, default on). If the
 * transaction is then rejected (something changed after the dry run), the membership row is put back;
 * the links stay revoked (fail closed). If `submit` throws, the outcome is unknown: the object is asked
 * whether the target is still a member, and the row is put back only if so.
 */
memberRoutes.delete("/:workspaceId/members/:userId", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const target = c.req.param("userId");
  const actor = c.get("user").id;
  const stub = workspaceStub(c.env, workspaceId);

  const verdict = await stub.checkRemoval(actor, target);
  if (!verdict.ok) return refuse(c, verdict.code, verdict.message);

  const db = c.env.DB;
  const now = Date.now();
  const keepOthers = c.req.query("invites") === "keep";
  const [removed] = await db.batch([
    db.prepare("DELETE FROM workspace_memberships WHERE workspace_id = ? AND user_id = ? RETURNING user_id").bind(workspaceId, target),
    keepOthers ? revokeInvitesBy(db, workspaceId, target, now) : revokeOpenInvites(db, workspaceId, now),
  ]);
  const deleted = (removed?.results.length ?? 0) > 0;
  const restore = async () => {
    if (!deleted) return;
    await db
      .prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .bind(workspaceId, target)
      .run();
  };

  let result: Awaited<ReturnType<typeof stub.submit>>;
  const txId = crypto.randomUUID();
  try {
    result = await stub.submit({ userId: actor, via: null }, { id: txId, projectId: null, ops: [{ kind: "member.remove", userId: target }] });
  } catch (e) {
    console.error(txLog("member removal failed", txId), workspaceId, e);
    const stillMember = await stub.memberRole(target).then(
      (role) => role !== null,
      () => true, // unknown: keep the directory row, as before the removal
    );
    if (!stillMember) return c.json({ ok: true }); // it committed before the RPC failed
    await restore();
    return refuse(c, "internal", "internal error");
  }
  if (!result.ok) {
    await restore();
    return refuse(c, result.code, result.message);
  }
  return c.json({ ok: true });
});
