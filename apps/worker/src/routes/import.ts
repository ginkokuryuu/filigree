// Task 4.5: Jira CSV, YouTrack JSON, and Filigree JSONL import routes.
// Never uses R2 (Global Constraints, 2026-12-13): works identically with or without `FILES`.
import { can } from "@filigree/domain";
import { Hono } from "hono";
import { z } from "zod";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { parseJiraCsv } from "../jobs/import/jira-csv";
import { runImportJob } from "../jobs/import/workflow";
import { parseFiligreeJsonl, parseYouTrackJson } from "../jobs/import/youtrack-json";
import { workspaceStub } from "../workspace/cross-project";
import { requireWorkspaceMembership } from "./sync";

const MAX_IMPORT_BYTES = 10 * 1024 * 1024; // 10 MiB

const importedCommentSchema = z.object({
  body: z.string(),
  authorEmail: z.string().optional(),
  createdAt: z.number().optional(),
});

const importedIssueSchema = z.object({
  sourceId: z.string().min(1),
  title: z.string(),
  description: z.string().default(""),
  stateName: z.string().optional(),
  priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3), z.literal(4)]).optional(),
  assigneeEmail: z.string().optional(),
  labels: z.array(z.string()).optional(),
  comments: z.array(importedCommentSchema).optional(),
});

const importBodySchema = z.object({
  source: z.enum(["jira-csv", "youtrack-json", "filigree-jsonl"]),
  projectId: z.string().uuid(),
  content: z.string().optional(),
  issues: z.array(importedIssueSchema).optional(),
  parseErrors: z.array(z.object({ row: z.number().int(), message: z.string() })).optional(),
});

export const importRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

importRoutes.post("/:workspaceId/import", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const userId = c.get("user").id;

  const len = Number(c.req.header("content-length") ?? "0");
  if (len > MAX_IMPORT_BYTES) return c.json({ error: "too_large", message: "import payload exceeds 10 MB" }, 413);

  const role = await workspaceStub(c.env, workspaceId).memberRole(userId);
  if (role === null || !can(role, "issue.write")) return c.json({ error: "forbidden" }, 403);

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    return c.json({ error: "invalid", message: "request body must be JSON" }, 400);
  }
  const parsed = importBodySchema.safeParse(rawBody);
  if (!parsed.success) return c.json({ error: "invalid", message: parsed.error.message }, 400);

  const { source, projectId, content } = parsed.data;
  let issues = parsed.data.issues;
  let parseErrors = parsed.data.parseErrors ?? [];

  if (content !== undefined) {
    const res =
      source === "jira-csv"
        ? parseJiraCsv(content)
        : source === "youtrack-json"
          ? parseYouTrackJson(content)
          : parseFiligreeJsonl(content);
    issues = res.issues;
    parseErrors = res.errors;
  }

  if (issues === undefined) {
    return c.json({ error: "invalid", message: "provide either content or issues" }, 400);
  }

  const jobId = crypto.randomUUID();
  const payload = {
    jobId,
    workspaceId,
    projectId,
    actorId: userId,
    source,
    issues: issues.map((i) => ({
      sourceId: i.sourceId,
      title: i.title,
      description: i.description,
      ...(i.stateName !== undefined ? { stateName: i.stateName } : {}),
      ...(i.priority !== undefined ? { priority: i.priority } : {}),
      ...(i.assigneeEmail !== undefined ? { assigneeEmail: i.assigneeEmail } : {}),
      ...(i.labels !== undefined ? { labels: i.labels } : {}),
      ...(i.comments !== undefined
        ? {
            comments: i.comments.map((cm) => ({
              body: cm.body,
              ...(cm.authorEmail !== undefined ? { authorEmail: cm.authorEmail } : {}),
              ...(cm.createdAt !== undefined ? { createdAt: cm.createdAt } : {}),
            })),
          }
        : {}),
    })),
    parseErrors,
  };

  if (c.env.IMPORT_WORKFLOW !== undefined) {
    const now = Date.now();
    await workspaceStub(c.env, workspaceId).upsertImportJob({
      id: jobId,
      source,
      projectId,
      actorId: userId,
      status: "queued",
      total: payload.issues.length + parseErrors.length,
      imported: 0,
      skipped: parseErrors.length,
      errors: parseErrors.slice(0, 200),
      createdAt: now,
      updatedAt: now,
    });
    await c.env.IMPORT_WORKFLOW.create({ id: jobId, params: payload });
    return c.json({ jobId, status: "queued" }, 202);
  }

  // Fallback when Workflow binding is absent (local tests without workflow runner): run directly.
  const job = await runImportJob(c.env, payload);
  return c.json(job, 200);
});

importRoutes.get("/:workspaceId/import/:jobId", requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const jobId = c.req.param("jobId");
  const job = await workspaceStub(c.env, workspaceId).getImportJob(jobId);
  if (job === null) return c.json({ error: "not_found" }, 404);
  return c.json(job);
});
