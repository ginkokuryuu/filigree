// Invite links (Task 2.2): `POST /api/w/:workspaceId/invites` creates one, `GET` the same path lists the
// open ones, `DELETE /api/w/:workspaceId/invites/:inviteId` revokes one, `GET /api/invites/:token`
// describes one to the invite page (no session needed), `POST /api/invites/:token/accept` joins. The
// token is 32 random bytes, base64url (`TOKEN_SHAPE`); D1 keeps only its SHA-256, and no route returns
// either. An invite also lets its holder sign up past the allowlist (auth/oauth.ts).
import { inviteRole, type Role } from "@filigree/domain";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  newToken,
  requireSession,
  SESSION_COLUMNS,
  SESSION_FROM,
  SESSION_WHERE,
  sessionFromRow,
  sessionToken,
  sha256,
  validateSession,
  TOKEN_SHAPE,
  type SessionRow,
  type SessionVariables,
} from "../auth/session";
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

/**
 * Creates a link. Only admins and owners. Answers `{ url, id }`: `id` is what `DELETE …/invites/:inviteId`
 * revokes (the measuring scripts revoke a link a failed run left open).
 */
inviteRoutes.post("/w/:workspaceId/invites", requireSession, requireWorkspaceMembership, async (c) => {
  const body = createBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  if (!(await managesInvites(c))) return c.json({ error: "forbidden" }, 403);

  const token = newToken();
  const id = crypto.randomUUID();
  const now = Date.now();
  await c.env.DB.prepare(
    "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)",
  )
    .bind(id, c.req.param("workspaceId"), await sha256(token), body.data.role, c.get("user").id, now, now + INVITE_TTL_MS, body.data.maxUses ?? null)
    .run();
  c.header("cache-control", "no-store");
  return c.json({ url: `${new URL(c.req.url).origin}/invite/${token}`, id }, 201);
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
 * The accept route's one D1 read: the session (under `validateSession`'s rules), the invite by its hash,
 * its workspace's slug and whether the user is already in the D1 directory. One row while the session is
 * valid, its invite columns null when no invite has that hash; no row otherwise. `?1` and `?2` are the
 * session's (session.ts `SESSION_WHERE`), `?3` the invite token's SHA-256.
 */
const ACCEPT_READ_SQL = `SELECT ${SESSION_COLUMNS}, i.id AS inviteId, i.workspace_id AS workspaceId, i.role, i.created_by AS createdBy,
    ${inviteStateColumns("i.")}, w.slug,
    EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.workspace_id = i.workspace_id AND m.user_id = u.id) AS member
  FROM ${SESSION_FROM} LEFT JOIN invites i ON i.token_hash = ?3 LEFT JOIN workspaces w ON w.id = i.workspace_id
  WHERE ${SESSION_WHERE}`;
/** The row when no invite has that hash: every invite column null (the `LEFT JOIN` found nothing). */
type NoInvite = { inviteId: null; workspaceId: null; role: null; createdBy: null; slug: null; member: 0 } & {
  [K in keyof InviteState]: null;
};
/** The row with the invite. `slug` is null only if its workspace row were gone (`workspaces` is the parent). */
type WithInvite = {
  inviteId: string;
  workspaceId: string;
  role: Exclude<Role, "owner">;
  createdBy: string;
  slug: string | null;
  member: number;
} & InviteState;
/** Discriminated on `inviteId`, so no invite column can be read before the 404 guard. */
type AcceptRead = SessionRow & (NoInvite | WithInvite);

/** Counted only when this accept is what adds the membership row (the batch is one transaction). */
const COUNT_USE_SQL =
  "UPDATE invites SET used_count = used_count + 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?)";
const JOIN_SQL = "INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING";
const REVOKE_SQL = "UPDATE invites SET revoked_at = COALESCE(revoked_at, ?) WHERE id = ?";

/**
 * Joins the workspace. The member is added in the object first (`addMember`, which logs them so other
 * clients see them, and refuses a link whose creator may no longer invite at that role), then the D1
 * membership with the use counted in the same batch: both steps are idempotent, so a retry after a
 * failure in between completes the join. A user already in the D1 directory consumes no use; while the
 * link is valid `addMember` still runs, which repairs a member the object lost. A race on the last use
 * can admit one extra member (accepted).
 *
 * CPU (task invite-cpu): the Worker's own work here is a fraction of a millisecond; what costs is each
 * round trip. So the session check is not the `requireSession` middleware but part of the one D1 read
 * (`ACCEPT_READ_SQL`), and the route makes three round trips: that read, the RPC, the write batch.
 */
inviteRoutes.post("/invites/:token/accept", async (c) => {
  c.header("cache-control", "no-store");
  // The gates in `requireSession`'s order: no valid session is 401 whatever the token, then a token not of
  // its shape is 404. A malformed cookie is refused before any query; a malformed token (never valid) costs
  // only the session lookup, which decides between 401 and 404.
  const cookie = sessionToken(c);
  if (cookie === undefined || !TOKEN_SHAPE.test(cookie)) return c.json({ error: "unauthenticated" }, 401);
  const token = c.req.param("token");
  const db = c.env.DB;
  if (!TOKEN_SHAPE.test(token)) {
    return (await validateSession(db, cookie)) ? c.json({ error: "not_found" }, 404) : c.json({ error: "unauthenticated" }, 401);
  }
  const [sessionHash, inviteHash] = await Promise.all([sha256(cookie), sha256(token)]);
  const row = await db.prepare(ACCEPT_READ_SQL).bind(sessionHash, Date.now(), inviteHash).first<AcceptRead>();
  if (!row) return c.json({ error: "unauthenticated" }, 401);
  if (row.inviteId === null || row.slug === null) return c.json({ error: "not_found" }, 404);
  const { user, avatar } = sessionFromRow(row);
  const joined = { workspaceId: row.workspaceId, slug: row.slug };
  const status = inviteStatus(row, Date.now());
  if (status !== "valid") return row.member === 1 ? c.json(joined) : c.json({ error: status }, 410);

  const added = await workspaceStub(c.env, row.workspaceId).addMember({
    userId: user.id,
    name: user.name ?? user.email,
    image: profileImage(c.env, user, avatar),
    role: row.role,
    invitedBy: row.createdBy,
  });
  if (added.refused) {
    // The creator was removed or lost the right to invite (a revocation that never landed): close the link.
    await db.prepare(REVOKE_SQL).bind(Date.now(), row.inviteId).run();
    return c.json({ error: "revoked" }, 410);
  }
  if (row.member === 1) return c.json(joined);
  await db.batch([
    db.prepare(COUNT_USE_SQL).bind(row.inviteId, row.workspaceId, user.id),
    db.prepare(JOIN_SQL).bind(row.workspaceId, user.id),
  ]);
  return c.json(joined);
});
