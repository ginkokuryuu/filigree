// Invite links (Task 2.2): `POST /api/w/:workspaceId/invites` creates one, `GET /api/invites/:token`
// describes it to the invite page (no session needed), `POST /api/invites/:token/accept` joins. The
// token is 32 random bytes, base64url (`TOKEN_SHAPE`); D1 keeps only its SHA-256. An invite also lets
// its holder sign up past the allowlist (auth/oauth.ts).
import { inviteRole, type Role } from "@filigree/domain";
import { Hono } from "hono";
import { z } from "zod";
import { newToken, requireSession, sha256, TOKEN_SHAPE, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import { requireWorkspaceMembership } from "./sync";

export const inviteRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/** An invite lasts 7 days from its creation. */
export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The largest `maxUses` a link takes (none: no limit). */
export const INVITE_MAX_USES = 1000;

export type InviteStatus = "valid" | "expired" | "used_up";

/** An invite row as the routes and the sign-in callback read it. */
export type InviteState = { expires_at: number; used_count: number; max_uses: number | null; signups: number };

/**
 * `expired` past `expires_at`; `used_up` once accepts or bypass sign-ups reach `max_uses`; else `valid`.
 * The sign-in callback admits a sign-up past the allowlist only on `valid` (oauth.ts).
 */
export function inviteStatus(row: InviteState, now: number): InviteStatus {
  if (row.expires_at <= now) return "expired";
  if (row.max_uses !== null && (row.used_count >= row.max_uses || row.signups >= row.max_uses)) return "used_up";
  return "valid";
}

const createBody = z.object({
  role: inviteRole,
  maxUses: z.number().int().min(1).max(INVITE_MAX_USES).optional(),
});

/**
 * Creates a link. Only admins and owners: the role lives only in the workspace object, so the route
 * asks it (one RPC); D1 keeps no role.
 */
inviteRoutes.post("/w/:workspaceId/invites", requireSession, requireWorkspaceMembership, async (c) => {
  const body = createBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  const workspaceId = c.req.param("workspaceId");
  const user = c.get("user");
  const role: Role | null = await workspaceStub(c.env, workspaceId).memberRole(user.id);
  if (role !== "owner" && role !== "admin") return c.json({ error: "forbidden" }, 403);

  const token = newToken();
  const now = Date.now();
  await c.env.DB.prepare(
    "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 0)",
  )
    .bind(crypto.randomUUID(), workspaceId, await sha256(token), body.data.role, user.id, now, now + INVITE_TTL_MS, body.data.maxUses ?? null)
    .run();
  c.header("cache-control", "no-store");
  return c.json({ url: `${new URL(c.req.url).origin}/invite/${token}` }, 201);
});

/** The invite page's facts. No session: a signed-out visitor sees whom the link is from before signing in. D1 only. */
inviteRoutes.get("/invites/:token", async (c) => {
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "no-referrer");
  const token = c.req.param("token");
  if (!TOKEN_SHAPE.test(token)) return c.json({ error: "not_found" }, 404);
  const row = await c.env.DB.prepare(
    `SELECT i.role, i.expires_at, i.used_count, i.max_uses, i.signups, w.name AS workspaceName, COALESCE(u.name, u.email) AS inviterName
     FROM invites i JOIN workspaces w ON w.id = i.workspace_id JOIN user u ON u.id = i.created_by WHERE i.token_hash = ?`,
  )
    .bind(await sha256(token))
    .first<InviteState & { role: Role; workspaceName: string; inviterName: string }>();
  if (!row) return c.json({ error: "not_found" }, 404);
  return c.json({ workspaceName: row.workspaceName, inviterName: row.inviterName, role: row.role, status: inviteStatus(row, Date.now()) });
});

/**
 * Joins the workspace. The member is added in the object first (`addMember`, which logs them so other
 * clients see them), then the D1 membership with the use counted in the same batch: both steps are
 * idempotent, so a retry after a failure in between completes the join. A user already in the D1
 * directory gets the same answer and consumes no use. A race on the last use can admit one extra
 * member (accepted).
 */
inviteRoutes.post("/invites/:token/accept", requireSession, async (c) => {
  c.header("cache-control", "no-store");
  const token = c.req.param("token");
  if (!TOKEN_SHAPE.test(token)) return c.json({ error: "not_found" }, 404);
  const user = c.get("user");
  const db = c.env.DB;
  const invite = await db
    .prepare(
      `SELECT i.id, i.workspace_id AS workspaceId, i.role, i.expires_at, i.used_count, i.max_uses, i.signups, w.slug,
         EXISTS (SELECT 1 FROM workspace_memberships m WHERE m.workspace_id = i.workspace_id AND m.user_id = ?) AS member
       FROM invites i JOIN workspaces w ON w.id = i.workspace_id WHERE i.token_hash = ?`,
    )
    .bind(user.id, await sha256(token))
    .first<InviteState & { id: string; workspaceId: string; role: Exclude<Role, "owner">; slug: string; member: number }>();
  if (!invite) return c.json({ error: "not_found" }, 404);
  const joined = { workspaceId: invite.workspaceId, slug: invite.slug };
  if (invite.member === 1) return c.json(joined);
  const status = inviteStatus(invite, Date.now());
  if (status !== "valid") return c.json({ error: status }, 410);

  await workspaceStub(c.env, invite.workspaceId).addMember({
    userId: user.id,
    name: user.name ?? user.email,
    image: user.image,
    role: invite.role,
  });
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
