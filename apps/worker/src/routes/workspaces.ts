// POST /api/workspaces, and the create-then-init sequence it shares with the dev seed.
import { isValidProjectKey } from "@filigree/domain";
import { Hono } from "hono";
import { z } from "zod";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { workspaceStub } from "../workspace/cross-project";
import type { InitOptions } from "../workspace/object";
import { profileImage } from "./avatars";

export const workspaceRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/** Lowercase letters, digits and single hyphens; 1–64 characters. */
export const workspaceSlug = z
  .string()
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "invalid slug");

export const firstProject = z.object({
  key: z.string().refine(isValidProjectKey, "invalid project key"),
  name: z.string().trim().min(1).max(100),
});

const createBody = z.object({
  name: z.string().trim().min(1).max(100),
  slug: workspaceSlug,
  firstProject,
});

export type NewWorkspace = {
  id: string;
  name: string;
  slug: string;
  owner: InitOptions["owner"];
  /** Every member's user id, the owner's included: one `workspace_memberships` row each. */
  memberIds: readonly string[];
  firstProject: InitOptions["firstProject"];
  /** Statements that must run first in the same D1 batch (the dev seed's `user` rows). */
  before?: readonly D1PreparedStatement[];
};

export type CreateResult = { ok: true; projectId: string } | { ok: false; error: "slug_taken" | "init_failed" };

/**
 * Writes the D1 `workspaces` and `workspace_memberships` rows in one batch, then calls the object's
 * `init` (the order of decision 0004's invite). If `init` throws, deletes those D1 rows again so a
 * retry with the same slug is not a 409.
 */
export async function createWorkspace(env: Env, ws: NewWorkspace): Promise<CreateResult> {
  const db = env.DB;
  try {
    await db.batch([
      ...(ws.before ?? []),
      db
        .prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(ws.id, ws.name, ws.slug, ws.owner.userId, Date.now()),
      ...ws.memberIds.map((userId) =>
        db
          .prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
          .bind(ws.id, userId),
      ),
    ]);
  } catch (e) {
    if (/UNIQUE constraint failed: workspaces\.slug/.test(String(e))) return { ok: false, error: "slug_taken" };
    throw e;
  }
  try {
    const { projectId } = await workspaceStub(env, ws.id).init({
      workspaceId: ws.id,
      owner: ws.owner,
      firstProject: ws.firstProject,
    });
    return { ok: true, projectId };
  } catch (e) {
    console.error("filigree: initialising workspace failed", ws.id, e);
    try {
      await db.batch([
        db.prepare("DELETE FROM workspace_memberships WHERE workspace_id = ?").bind(ws.id),
        db.prepare("DELETE FROM workspaces WHERE id = ?").bind(ws.id),
      ]);
    } catch (rollback) {
      // The slug stays taken until someone deletes the rows by hand; the caller still gets init_failed.
      console.error("filigree: rolling back workspace failed", ws.id, rollback);
    }
    return { ok: false, error: "init_failed" };
  }
}

workspaceRoutes.post("/", requireSession, async (c) => {
  const parsed = createBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid", message: parsed.error.issues[0]?.message ?? "invalid" }, 400);
  const { name, slug } = parsed.data;
  const user = c.get("user");
  const id = crypto.randomUUID();
  const result = await createWorkspace(c.env, {
    id,
    name,
    slug,
    owner: { userId: user.id, name: user.name ?? user.email, image: profileImage(c.env, user, c.get("avatar")) },
    memberIds: [user.id],
    firstProject: parsed.data.firstProject,
  });
  if (!result.ok) return c.json({ error: result.error }, result.error === "slug_taken" ? 409 : 500);
  return c.json({ id, slug }, 201);
});
