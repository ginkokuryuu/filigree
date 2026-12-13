// Invite links (Task 2.2): `POST /api/w/:workspaceId/invites` creates one, `GET` the same path lists the
// open ones, `DELETE /api/w/:workspaceId/invites/:inviteId` revokes one, `GET /api/invites/:token`
// describes one to the invite page (no session needed), `POST /api/invites/:token/accept` joins. The
// token is 32 random bytes, base64url (`TOKEN_SHAPE`); D1 keeps only its SHA-256, and no route returns
// either. An invite also lets its holder sign up past the allowlist (auth/oauth.ts).
import { inviteRole, type Role } from "@filigree/domain";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { newToken, requireSession, sha256, TOKEN_SHAPE, type SessionVariables } from "../auth/session";
import { inviteStateColumns, inviteStatus, type InviteState } from "../db/invites";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { profileImage } from "./avatars";
import { requireWorkspaceMembership } from "./sync";

type InviteRoute = { Bindings: Env; Variables: SessionVariables };

export const inviteRoutes = new Hono<InviteRoute>();

/** An invite lasts 7 days from its creation. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The largest `maxUses` a link takes (none: no limit). */
export const INVITE_MAX_USES = 1000;
/** Most open links `GET /api/w/:id/invites` lists, newest first. */
export const INVITE_LIST_MAX = 100;

const createBody = z.object({
  role: inviteRole,
  maxUses: z.number().int().min(1).max(INVITE_MAX_USES).optional(),
});

/**
 * Whether the session's user may manage this workspace's links: an owner or admin. The role lives only
 * in the workspace object, so the route asks it (one RPC); D1 keeps no role.
 */
async function managesInvites(c: Context<InviteRoute>): Promise<boolean> {
  const role: Role | null = await workspaceStub(c.env, c.req.param("workspaceId")!).memberRole(c.get("user").id);
  return role === "owner" || role === "admin";
}

/** Creates a link. Only admins and owners. */
inviteRoutes.post("/w/:workspaceId/invites", requireSession, requireWorkspaceMembership, async (c) => {
  const body = createBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  if (!(await managesInvites(c))) return c.json({ error: "forbidden" }, 403);

  const token = newToken();
  const now = Date.now();
  await c.env.DB.prepare(
    "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)",
  )
    .bind(crypto.randomUUID(), c.req.param("workspaceId"), await sha256(token), body.data.role, c.get("user").id, now, now + INVITE_TTL_MS, body.data.maxUses ?? null)
    .run();
  c.header("cache-control", "no-store");
  return c.json({ url: `${new URL(c.req.url).origin}/invite/${token}` }, 201);
});

/** One open link as Settings → Members lists it: never its token or hash, never an email. */
export type InviteListItem = {
  id: string;
  role: Exclude<Role, "owner">;
  createdById: string;
  /** null when the creator has no display name. */
  createdByName: string | null;
  createdAt: number;
  expiresAt: number;
  usedCount: number;
  maxUses: number | null;
};

/** The workspace's open links (not revoked, not expired, not used up), newest first. Only admins and owners. */
inviteRoutes.get("/w/:workspaceId/invites", requireSession, requireWorkspaceMembership, async (c) => {
  if (!(await managesInvites(c))) return c.json({ error: "forbidden" }, 403);
  const { results } = await c.env.DB.prepare(
    `SELECT i.id, i.role, i.created_by AS createdById, u.name AS createdByName, i.created_at AS createdAt,
       i.expires_at AS expiresAt, i.used_count AS usedCount, i.max_uses AS maxUses
     FROM invites i JOIN user u ON u.id = i.created_by
     WHERE i.workspace_id = ? AND i.revoked_at IS NULL AND i.expires_at > ?
       AND (i.max_uses IS NULL OR (i.used_count < i.max_uses AND i.signups < i.max_uses))
     ORDER BY i.created_at DESC, i.id LIMIT ?`,
  )
    .bind(c.req.param("workspaceId"), Date.now(), INVITE_LIST_MAX)
    .all<InviteListItem>();
  c.header("cache-control", "private, no-store");
  return c.json({ invites: results });
});

/** Revokes one link of this workspace. Only admins and owners; 404 for an id that is not this workspace's. */
inviteRoutes.delete("/w/:workspaceId/invites/:inviteId", requireSession, requireWorkspaceMembership, async (c) => {
  if (!(await managesInvites(c))) return c.json({ error: "forbidden" }, 403);
  const revoked = await c.env.DB.prepare(
    "UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ? AND workspace_id = ? RETURNING id",
  )
    .bind(Date.now(), c.req.param("inviteId"), c.req.param("workspaceId"))
    .first();
  if (revoked === null) return c.json({ error: "not_found" }, 404);
  return c.json({ ok: true });
});

/**
 * The invite page's facts. No session: a signed-out visitor sees whom the link is from before signing
 * in. D1 only. `inviterName` is the creator's display name, null without one: never their email.
 */
inviteRoutes.get("/invites/:token", async (c) => {
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "no-referrer");
  const token = c.req.param("token");
  if (!TOKEN_SHAPE.test(token)) return c.json({ error: "not_found" }, 404);
  const row = await c.env.DB.prepare(
    `SELECT i.role, ${inviteStateColumns("i.")}, w.name AS workspaceName, u.name AS inviterName
     FROM invites i JOIN workspaces w ON w.id = i.workspace_id JOIN user u ON u.id = i.created_by WHERE i.token_hash = ?`,
  )
    .bind(await sha256(token))
    .first<InviteState & { role: Role; workspaceName: string; inviterName: string | null }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ workspaceName: row.workspaceName, inviterName: row.inviterName, role: row.role, status: inviteStatus(row, Date.now()) });
});

/**
 * Joins the workspace. The member is added in the object first (`addMember`, which logs them so other
 * clients see them, and refuses a link whose creator may no longer invite at that role), then the D1
 * membership with the use counted in the same batch: both steps are idempotent, so a retry after a
 * failure in between completes the join. A user already in the D1 directory consumes no use; while the
 * link is valid `addMember` still runs, which repairs a member the object lost. A race on the last use
 * can admit one extra member (accepted).
 */
inviteRoutes.post("/invites/:token/accept", requireSession, async (c) => {
  c.header("cache-control", "no-store");
  const token = c.req.param("token");
  if (!TOKEN_SHAPE.test(token)) return c.json({ error: "not_found" }, 404);
  const user = c.get("user");
  const db = c.env.DB;
  const invite = await db
    .prepare(
      `SELECT i.id, i.workspace_id AS workspaceId, i.role, i.created_by AS createdBy, ${inviteStateColumns("i.")}, w.slug,
         EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.workspace_id = i.workspace_id AND m.user_id = ?) AS member
       FROM invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ?`,
    )
    .bind(user.id, await sha256(token))
    .first<InviteState & { id: string; workspaceId: string; role: Exclude<Role, "owner">; createdBy: string; slug: string; member: number }>();
  if (!invite) return c.json({ error: "not_found" }, 404);
  const joined = { workspaceId: invite.workspaceId, slug: invite.slug };
  const status = inviteStatus(invite, Date.now());
  if (status !== "valid") return invite.member === 1 ? c.json(joined) : c.json({ error: status }, 410);

  const added = await workspaceStub(c.env, invite.workspaceId).addMember({
    userId: user.id,
    name: user.name ?? user.email,
    image: profileImage(c.env, user, c.get("avatar")),
    role: invite.role,
    invitedBy: invite.createdBy,
  });
  if (added.refused) {
    // The creator was removed or lost the right to invite (a revocation that never landed): close the link.
    await db.prepare("UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?").bind(Date.now(), invite.id).run();
    return c.json({ error: "revoked" }, 410);
  }
  if (invite.member === 1) return c.json(joined);
  await db.batch([
    // Counted only when this accept is what adds the membership row (the batch is one transaction).
    db
      .prepare(
        "UPDATE invites SET used_count = used_count + 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?)",
      )
      .bind(invite.id, invite.workspaceId, user.id),
    db
      .prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
      .bind(invite.workspaceId, user.id),
  ]);
  return c.json(joined);
});
