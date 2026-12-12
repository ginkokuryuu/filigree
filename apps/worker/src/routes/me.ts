import { Hono } from "hono";
import type { Env } from "../env";
import { requireSession, type SessionVariables } from "../auth/session";

export const meRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/** The signed-in user and the workspaces they belong to. */
meRoutes.get("/", requireSession, async (c) => {
  const user = c.get("user");
  const { results } = await c.env.DB.prepare(
    "SELECT w.id, w.name, w.slug FROM workspace_memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = ? ORDER BY w.name, w.id",
  )
    .bind(user.id)
    .all<{ id: string; name: string; slug: string }>();
  c.header("cache-control", "private, no-store");
  return c.json({ user, workspaces: results });
});
