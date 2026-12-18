// Task 4.6: bulk edit (`POST /api/w/:id/bulk`) and paged workspace export (`GET /api/w/:id/export?cursor=`).
// Exports never use R2 (Global Constraints, 2026-12-13): the browser walks pages and downloads JSONL directly.
import { can } from "@filigree/domain";
import { parseQuery } from "@filigree/query";
import { Hono } from "hono";
import { z } from "zod";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { runBulkEdit } from "../jobs/bulk-edit";
import { issueHistory, listLabels, listMembers, listWorkflowStates, searchAcrossProjects, workspaceStub } from "../workspace/cross-project";
import { requireWorkspaceMembership } from "./sync";

const bulkPatchSchema = z
  .object({
    stateId: z.string().uuid().optional(),
    stateName: z.string().min(1).max(100).optional(),
    assigneeId: z.string().min(1).nullable().optional(),
    priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  })
  .strict()
  .refine((p) => p.stateId !== undefined || p.stateName !== undefined || p.assigneeId !== undefined || p.priority !== undefined, {
    message: "patch must set at least one field (stateId, stateName, assigneeId, or priority)",
  });

const bulkBodySchema = z.object({
  query: z.string().max(1000),
  patch: bulkPatchSchema,
});

export const exportRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

exportRoutes.post("/:workspaceId/bulk", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const userId = c.get("user").id;

  const role = await workspaceStub(c.env, workspaceId).memberRole(userId);
  if (role === null || !can(role, "issue.write")) return c.json({ error: "forbidden" }, 403);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "invalid", message: "request body must be JSON" }, 400);
  }
  const parsed = bulkBodySchema.safeParse(rawBody);
  if (!parsed.success) return c.json({ error: "invalid", message: parsed.error.message }, 400);

  const q = parseQuery(parsed.data.query);
  if (!q.ok) return c.json({ error: "invalid", message: q.error.message, offset: q.error.offset }, 400);

  const p = parsed.data.patch;
  const payload = {
    workspaceId,
    actorId: userId,
    query: parsed.data.query,
    patch: {
      ...(p.stateId !== undefined ? { stateId: p.stateId } : {}),
      ...(p.stateName !== undefined ? { stateName: p.stateName } : {}),
      ...(p.assigneeId !== undefined ? { assigneeId: p.assigneeId } : {}),
      ...(p.priority !== undefined ? { priority: p.priority } : {}),
    },
  };

  if (c.env.BULK_EDIT_WORKFLOW !== undefined) {
    const id = crypto.randomUUID();
    await c.env.BULK_EDIT_WORKFLOW.create({ id, params: payload });
    return c.json({ jobId: id, status: "queued" }, 202);
  }

  const result = await runBulkEdit(c.env, payload);
  return c.json(result, 200);
});

exportRoutes.get("/:workspaceId/export", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const userId = c.get("user").id;
  const cursor = c.req.query("cursor") ?? null;

  const ast = parseQuery("");
  if (!ast.ok) return c.json({ error: "internal" }, 500);

  const page = await searchAcrossProjects(c.env, workspaceId, { userId, via: null }, ast.ast, {
    projectIds: null,
    cursor,
  });
  if ("error" in page) {
    const status = page.error === "forbidden" ? 403 : page.error === "bad_cursor" ? 400 : 503;
    return c.json(page, status);
  }

  // Load lookup tables for human-readable export fields (stateName, label names, assignee email).
  const [statesRes, labelsRes, membersRes] = await Promise.all([
    listWorkflowStates(c.env, workspaceId, userId, null, null),
    listLabels(c.env, workspaceId, userId, null),
    listMembers(c.env, workspaceId, userId, null),
  ]);
  const stateNameById = new Map<string, string>();
  if (!("error" in statesRes)) {
    for (const s of statesRes.items) stateNameById.set(s.id, s.name);
  }
  const labelNameById = new Map<string, string>();
  if (!("error" in labelsRes)) {
    for (const l of labelsRes.items) labelNameById.set(l.id, l.name);
  }
  const emailByUserId = new Map<string, string>();
  if (!("error" in membersRes) && membersRes.items.length > 0) {
    const ids = membersRes.items.map((m) => m.id);
    for (let i = 0; i < ids.length; i += 50) {
      const slice = ids.slice(i, i + 50);
      const res = await c.env.DB.prepare(`SELECT id, email FROM user WHERE id IN (${slice.map(() => "?").join(", ")})`)
        .bind(...slice)
        .all<{ id: string; email: string }>();
      for (const r of res.results) if (r.email) emailByUserId.set(r.id, r.email);
    }
  }

  // Fetch labels, comments, and activity per issue via `issueHistory` (works across split hosts).
  const items = await Promise.all(
    page.issues.map(async (issue) => {
      const hist = await issueHistory(c.env, workspaceId, userId, issue.key, {});
      const labelNames =
        "error" in hist
          ? []
          : hist.labelIds.map((id) => labelNameById.get(id)).filter((n): n is string => n !== undefined);
      const comments =
        "error" in hist
          ? []
          : hist.comments.items.map((cm) => ({
              id: cm.id,
              body: cm.body,
              author: emailByUserId.get(cm.authorId) ?? cm.authorId,
              createdAt: cm.createdAt,
            }));
      const activity =
        "error" in hist
          ? []
          : hist.activity.items.map((a) => ({
              id: a.id,
              field: a.field,
              fromValue: a.fromValue,
              toValue: a.toValue,
              actor: a.actor,
              createdAt: a.createdAt,
            }));
      return {
        id: issue.id,
        key: issue.key,
        projectId: issue.projectId,
        title: issue.title,
        description: issue.description,
        state: stateNameById.get(issue.stateId) ?? issue.stateId,
        priority: issue.priority,
        assignee: issue.assigneeId ? (emailByUserId.get(issue.assigneeId) ?? issue.assigneeId) : null,
        labels: labelNames,
        createdAt: issue.createdAt,
        updatedAt: issue.updatedAt,
        archivedAt: issue.archivedAt,
        comments,
        activity,
      };
    }),
  );

  return c.json({ items, nextCursor: page.nextCursor });
});
