// /api/dev/*: endpoints that write data or mint sessions for tests, e2e and staging. All of them sit
// behind `requireDevEndpoints`, which app.ts registers on /api/dev/* ahead of every route mount, so
// they are off unless explicitly enabled (and a route added here can never be reached unguarded).
// The dev seed posts one batch per request (generating or loading a whole workspace in one request is
// far over 10 ms of CPU).
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import { createDevSession } from "../auth/session";
import type { Env } from "../env";
import { quotaStub } from "../quota/stub";
import { workspaceStub } from "../workspace/cross-project";
import { SEED_ROWS_MAX, SEED_TABLES, role, seedRowSchemas, seedRowsMax } from "../workspace/dev-seed";
import { createWorkspace, firstProject, workspaceSlug } from "./workspaces";

export const devRoutes = new Hono<{ Bindings: Env }>();

const DEV_KEY_HEADER = "x-filigree-dev-key";
const encoder = new TextEncoder();
const sha256 = (s: string) => crypto.subtle.digest("SHA-256", encoder.encode(s));

/**
 * 404 (the same as an unknown route, whichever check failed) unless the secret `DEV_ENDPOINTS_KEY`
 * is set and non-empty, `ENVIRONMENT` is not `"production"`, and the request's dev key header equals
 * the key. `ENVIRONMENT` alone is not enough: a self-hosted deploy gets `"development"`. The values
 * are compared as SHA-256 digests in constant time (`timingSafeEqual` needs equal lengths).
 */
export const requireDevEndpoints: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  const key = c.env.DEV_ENDPOINTS_KEY;
  if (!key || c.env.ENVIRONMENT === "production") return c.notFound();
  const given = c.req.header(DEV_KEY_HEADER);
  if (given === undefined) return c.notFound();
  const [a, b] = await Promise.all([sha256(given), sha256(key)]);
  if (!crypto.subtle.timingSafeEqual(a, b)) return c.notFound();
  await next();
};

/** Dev row keys and ids: capped, since row keys end up in snapshot cursors (as the dev session caps user ids). */
const id = z.string().min(1).max(200);

const sessionBody = z.object({ userId: id });

/**
 * A new session for `userId` (a verified user `<userId>@dev.invalid` is created if missing), for scripts
 * that drive a deployed Worker (`scripts/load-staging.ts`). `cookie` is the session token only: callers
 * send it as `__Host-filigree_session=<cookie>`.
 */
devRoutes.post("/session", async (c) => {
  const body = sessionBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  const { token } = await createDevSession(c.env.DB, body.data.userId);
  return c.json({ cookie: token }, 201);
});

/**
 * Sets the deployment's daily quota counters (today's uploads, today's client registrations) back to 0. The e2e
 * global setup calls it before each run: repeated local runs would otherwise spend a UTC day's caps, and the
 * attachment specs (and the perf gate after them) would fail for the rest of the day.
 */
devRoutes.post("/quota/reset-daily", async (c) => {
  await quotaStub(c.env).devResetDailyCounters();
  return c.json({ reset: true });
});

const workspaceExists = async (env: Env, workspaceId: string) =>
  (await env.DB.prepare("SELECT 1 AS x FROM workspaces WHERE id = ?").bind(workspaceId).first()) !== null;

const seedWorkspaceBody = z.object({
  slug: workspaceSlug,
  /** The seed's member rows; `members[0]` is the owner. */
  members: z.array(seedRowSchemas.members).min(1).max(100),
  firstProject,
});

/**
 * Creates the D1 directory rows (a verified `user` per member if missing, the workspace, a membership
 * per member) and inits the object with `members[0]` as owner. An existing slug changes nothing.
 */
devRoutes.post("/seed/workspace", async (c) => {
  const parsed = seedWorkspaceBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return c.json({ error: "invalid", message: parsed.error.issues[0]?.message ?? "invalid" }, 400);
  const { slug, members } = parsed.data;
  const owner = members[0]!;
  const db = c.env.DB;

  const existing = await db
    .prepare("SELECT id, created_by FROM workspaces WHERE slug = ?")
    .bind(slug)
    .first<{ id: string; created_by: string }>();
  if (existing) {
    // Idempotent on an initialized object: writes nothing, returns the first project's id.
    const { projectId } = await workspaceStub(c.env, existing.id).init({
      workspaceId: existing.id,
      owner: { userId: existing.created_by, name: owner.name, image: owner.image },
      firstProject: parsed.data.firstProject,
    });
    return c.json({ workspaceId: existing.id, ownerUserId: existing.created_by, projectId, created: false });
  }

  const now = Date.now();
  const workspaceId = crypto.randomUUID();
  const result = await createWorkspace(c.env, {
    id: workspaceId,
    name: slug,
    slug,
    owner: { userId: owner.user_id, name: owner.name, image: owner.image },
    memberIds: members.map((m) => m.user_id),
    firstProject: parsed.data.firstProject,
    // As in createDevSession: verified, email `<userId>@dev.invalid`; an existing user row is kept.
    before: members.map((m) =>
      db
        .prepare(
          "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .bind(m.user_id, m.name, `${m.user_id}@dev.invalid`, m.image, now, now),
    ),
  });
  if (!result.ok) return c.json({ error: result.error }, result.error === "slug_taken" ? 409 : 500);
  return c.json({ workspaceId, ownerUserId: owner.user_id, projectId: result.projectId, created: true }, 201);
});

const seedRowsBody = z.object({
  workspaceId: id,
  table: z.enum(SEED_TABLES),
  rows: z.array(z.unknown()).max(SEED_ROWS_MAX),
});

/** Upserts one batch of seed rows by primary key. Writes no `sync_log`, so open sockets learn nothing. */
devRoutes.post("/seed/rows", async (c) => {
  const body = seedRowsBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  const { workspaceId, table } = body.data;
  const rows = z.array(seedRowSchemas[table]).max(seedRowsMax(table)).safeParse(body.data.rows);
  if (!rows.success) return c.json({ error: "invalid", message: rows.error.issues[0]?.message ?? "invalid" }, 400);
  if (!(await workspaceExists(c.env, workspaceId))) return c.json({ error: "not_found" }, 404);
  await workspaceStub(c.env, workspaceId).devSeedRows(table, rows.data);
  return c.json({ upserted: rows.data.length });
});

const pruneBody = z.object({
  /** Letters and digits, then a dash (`perf-`): no LIKE wildcard can be in it. */
  slugPrefix: z.string().regex(/^[a-z0-9]{1,20}-$/),
  olderThanMs: z.number().int().min(0),
});
/** Workspaces deleted per prune request: each is one object RPC, well inside a request's subrequests. */
export const PRUNE_MAX = 20;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Deletes the workspaces whose slug starts with `slugPrefix` and that are older than `olderThanMs`, at most
 * `PRUNE_MAX` a request (`more` says whether others are left): each object's storage, then its D1 row, which
 * cascades to the memberships and invite links. Local only (`wrangler dev` on localhost, `ENVIRONMENT`
 * development): the e2e global setup drops the perf workspaces earlier runs left, which otherwise pile up in the
 * local D1 and push the perf owner's `/api/me` past its 200-workspace cap.
 */
devRoutes.post("/workspaces/prune", async (c) => {
  if (c.env.ENVIRONMENT !== "development" || !LOCAL_HOSTS.has(new URL(c.req.url).hostname)) return c.notFound();
  const body = pruneBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  const db = c.env.DB;
  const { results } = await db
    .prepare("SELECT id FROM workspaces WHERE slug LIKE ? AND created_at < ? ORDER BY created_at LIMIT ?")
    .bind(`${body.data.slugPrefix}%`, Date.now() - body.data.olderThanMs, PRUNE_MAX + 1)
    .all<{ id: string }>();
  const ids = results.slice(0, PRUNE_MAX).map((r) => r.id);
  for (const id of ids) await workspaceStub(c.env, id).devWipe();
  if (ids.length > 0) await db.batch(ids.map((id) => db.prepare("DELETE FROM workspaces WHERE id = ?").bind(id)));
  return c.json({ deleted: ids.length, more: results.length > PRUNE_MAX });
});

const memberBody = z.object({
  workspaceId: id,
  userId: id,
  role,
  projectIds: z.array(id).max(50).optional(),
  /** The member's name in the workspace, instead of the user's (an e2e test that tells a name from an id). */
  name: z.string().trim().min(1).max(100).optional(),
});

/**
 * Adds or updates a member: the D1 membership first, then the object's `members` and `project_members`
 * rows, whose `onMirrorChanged` sends `visibility` to the user's open sockets. Nothing is logged or
 * broadcast. The user must already exist (`POST /api/dev/session` or the test helper `signIn`).
 */
devRoutes.post("/member", async (c) => {
  const body = memberBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: "invalid", message: body.error.issues[0]?.message ?? "invalid" }, 400);
  const { workspaceId, userId, projectIds = [] } = body.data;
  const db = c.env.DB;
  if (!(await workspaceExists(c.env, workspaceId))) return c.json({ error: "not_found" }, 404);
  const user = await db
    .prepare("SELECT name, email, image FROM user WHERE id = ?")
    .bind(userId)
    .first<{ name: string | null; email: string; image: string | null }>();
  if (!user) return c.json({ error: "no_user" }, 404);

  await db
    .prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING")
    .bind(workspaceId, userId)
    .run();
  const added = await workspaceStub(c.env, workspaceId).devAddMember({
    userId,
    role: body.data.role,
    name: body.data.name ?? user.name ?? user.email,
    image: user.image,
    projectIds,
  });
  if (!added) return c.json({ error: "unknown_project" }, 400);
  return c.json({ ok: true });
});

const syncLogQuery = z.union([
  z.object({ workspaceId: id, txId: id }).strict(),
  z.object({ workspaceId: id, entityId: id }).strict(),
]);

/**
 * The `sync_log` changes of one transaction (`txId`) or of one entity (`entityId`), oldest first, for
 * e2e tests that check what a client sent (an offline edit's `txId` is unknown to the test). At most
 * 1000; `truncated: true` says there were more.
 */
devRoutes.get("/sync-log", async (c) => {
  const query = syncLogQuery.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid", message: "workspaceId and exactly one of txId, entityId" }, 400);
  const { workspaceId } = query.data;
  if (!(await workspaceExists(c.env, workspaceId))) return c.json({ error: "not_found" }, 404);
  const filter = "txId" in query.data ? { txId: query.data.txId } : { entityId: query.data.entityId };
  return c.json(await workspaceStub(c.env, workspaceId).devSyncLog(filter));
});
