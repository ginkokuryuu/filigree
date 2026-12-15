// Invite rules shared by the invite routes (routes/invites.ts), the sign-in callback's allowlist bypass
// (auth/oauth.ts) and member removal (routes/members.ts): what makes a link usable, and its revocation.
import type { Role } from "@filigree/domain";

export type InviteStatus = "valid" | "expired" | "used_up" | "revoked";

/** An invite row as the routes and the sign-in callback read it. */
export type InviteState = {
  expires_at: number;
  used_count: number;
  max_uses: number | null;
  signups: number;
  revoked_at: number | null;
};

/**
 * `revoked` once revoked; `expired` past `expires_at`; `used_up` once accepts or bypass sign-ups reach
 * `max_uses`; else `valid`. The sign-in callback admits a sign-up past the allowlist only on `valid`.
 */
export function inviteStatus(row: InviteState, now: number): InviteStatus {
  if (row.revoked_at !== null) return "revoked";
  if (row.expires_at <= now) return "expired";
  if (row.max_uses !== null && (row.used_count >= row.max_uses || row.signups >= row.max_uses)) return "used_up";
  return "valid";
}

/** The columns `InviteState` reads, for a SELECT on `invites` (aliased `i` when `alias` is given). */
export const inviteStateColumns = (alias = ""): string =>
  ["expires_at", "used_count", "max_uses", "signups", "revoked_at"].map((c) => `${alias}${c}`).join(", ");

/**
 * Revokes the still-open links `userId` created in the workspace: run when they are removed, and when a
 * role change takes away their right to invite. Returned unexecuted, so the caller can batch it.
 */
export function revokeInvitesBy(db: D1Database, workspaceId: string, userId: string, now: number): D1PreparedStatement {
  return db
    .prepare("UPDATE invites SET revoked_at = ? WHERE workspace_id = ? AND created_by = ? AND revoked_at IS NULL")
    .bind(now, workspaceId, userId);
}

/**
 * Revokes every still-open link of the workspace (not revoked and not expired; a used-up one is revoked too,
 * harmlessly): the default when a member is removed, so they cannot rejoin through another admin's link.
 * Returned unexecuted, so the caller can batch it.
 */
export function revokeOpenInvites(db: D1Database, workspaceId: string, now: number): D1PreparedStatement {
  return db
    .prepare("UPDATE invites SET revoked_at = ? WHERE workspace_id = ? AND revoked_at IS NULL AND expires_at > ?")
    .bind(now, workspaceId, now);
}

/** Roles from least to most. An invite may not grant more than its creator holds. */
const RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2, owner: 3 };

/**
 * Whether a link made by someone who now holds `creatorRole` (null: no longer a member) may still admit
 * someone as `inviteRole`: the creator must still be an owner or admin, and hold at least that role.
 */
export function creatorStillInvites(creatorRole: Role | null, inviteRole: Role): boolean {
  if (creatorRole !== "owner" && creatorRole !== "admin") return false;
  return RANK[inviteRole] <= RANK[creatorRole];
}
