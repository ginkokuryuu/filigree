import { sql } from "drizzle-orm";
import { check, index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

// Central D1: users, sign-in rows and the workspace directory (decision 0005).
// Timestamps are epoch milliseconds, the same convention as packages/domain.

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name"),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  // The provider's picture, refreshed at sign-in; an uploaded avatar never overwrites it.
  image: text("image"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  // The uploaded avatar (Task 2.3), in R2 at `avatars/<id>/<version>`: its upload time, which is the `v` of its URL,
  // and its size in bytes (what a new upload frees in the quota object). Both null when there is none.
  avatarVersion: integer("avatar_version"),
  avatarSize: integer("avatar_size"),
});

// One row per linked provider identity. No provider tokens are stored.
export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    providerId: text("provider_id").notNull(),
    accountId: text("account_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [
    // Every OAuth callback looks an account up by this pair.
    uniqueIndex("account_provider_account_unique").on(t.providerId, t.accountId),
    index("account_user_id_idx").on(t.userId),
  ],
);

// Only the SHA-256 of the session token is stored.
export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    tokenHash: text("token_hash").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    expiresAt: integer("expires_at").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("session_user_id_idx").on(t.userId)],
);

// Directory only; roles live in the workspace object.
export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  createdBy: text("created_by")
    .notNull()
    .references(() => user.id),
  createdAt: integer("created_at").notNull(),
});

export const workspaceMemberships = sqliteTable(
  "workspace_memberships",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
  },
  // The user_id index serves `GET /api/me` (a user's workspaces) and the cascade from `user`.
  (t) => [primaryKey({ columns: [t.workspaceId, t.userId] }), index("workspace_memberships_user_id_idx").on(t.userId)],
);

/**
 * Invite links (Task 2.2). Only the SHA-256 of the token is stored. `used_count` counts accepts and
 * `signups` the sign-ups the invite admitted past the allowlist; `max_uses` null means no limit. The
 * named CHECK is how a sign-up that took the last slot in a race fails: the callback maps exactly
 * `invites_signups_max` to `signup_not_allowed`. The role is the one the invite grants, never `owner`.
 */
export const invites = sqliteTable(
  "invites",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    role: text("role", { enum: ["admin", "member", "viewer"] }).notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    usedCount: integer("used_count").notNull().default(0),
    maxUses: integer("max_uses"),
    signups: integer("signups").notNull().default(0),
    // Set when an owner or admin revokes the link, or its creator is removed or loses the right to invite.
    revokedAt: integer("revoked_at"),
  },
  (t) => [
    index("invites_workspace_id_idx").on(t.workspaceId),
    check("invites_signups_max", sql`${t.maxUses} IS NULL OR ${t.signups} <= ${t.maxUses}`),
  ],
);
