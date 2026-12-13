import { Hono } from "hono";
import type { Env } from "../env";
import { requireSession, WORKSPACES_PER_USER_MAX, type SessionVariables } from "../auth/session";
import { attachmentsEnabled } from "../config/attachments";
import { profileImage } from "./avatars";

export const meRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/** Most workspaces `GET /api/me` lists (a capped list, not a paged one: the app needs them all at once). */
export const ME_WORKSPACES_MAX = WORKSPACES_PER_USER_MAX;

/**
 * The signed-in user and the workspaces they belong to, by name, at most `ME_WORKSPACES_MAX`. `user.image`
 * is the picture to show (the uploaded avatar while R2 is on, else the provider's) and `user.providerImage`
 * the provider's, which the client falls back to when the avatar cannot be read. `features.attachments`:
 * whether this deployment has R2 (`FILES`), so attachments and avatar uploads are on.
 */
meRoutes.get("/", requireSession, async (c) => {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    "SELECT w.id, w.name, w.slug FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name, w.id LIMIT ?",
  )
    .bind(user.id, ME_WORKSPACES_MAX)
    .all<{ id: string; name: string; slug: string }>();
  c.header("cache-control", "private, no-store");
  const features = { attachments: attachmentsEnabled(c.env) };
  return c.json({ user: { ...user, image: profileImage(c.env, user, c.get("avatar")), providerImage: user.image }, workspaces: results, features });
});
