// The delete tools (Task 3.10), scope `delete`, each charged once to the agent's delete limit (10 a minute, decision
// 0008). Task 3.8's ops: deletes are soft (an issue goes to the Trash and keeps its key; `restore_issue` brings it
// back) and archiving hides without deleting. One issue per call: there is no bulk delete (Global Constraints).
import { z } from "zod";
import { lookup } from "../../workspace/cross-project";
import type { Resolved } from "../../workspace/reads";
import { defineTool, ok, submitOps, unwrap, UNTRUSTED, type ToolContext, type ToolDef } from "./common";

const keyArg = z.string().min(3).max(32).describe('The issue key, e.g. "WEB-123".');
const archivedArg = z.boolean().optional().describe("false unarchives; default true.");

async function resolve(ctx: ToolContext, q: Parameters<typeof lookup>[3]): Promise<Resolved> {
  return unwrap(await lookup(ctx.env, ctx.props.workspaceId, ctx.props.userId, q));
}

const deleteIssue = defineTool({
  name: "delete_issue",
  title: "Delete an issue",
  description: `Move one issue to the Trash. Deletes are soft: the issue keeps its key, leaves searches and lists, and restore_issue brings it back. Returns { key, deleted: true }. ${UNTRUSTED}`,
  ops: ["issue.delete"],
  input: z.object({ key: keyArg }),
  run: async (ctx, { key }) => {
    const issue = (await resolve(ctx, { issueKey: key })).issue!;
    await submitOps(ctx, issue.projectId, [{ kind: "issue.delete", issueId: issue.id }], "delete");
    return ok({ key: issue.key, deleted: true });
  },
});

const restoreIssue = defineTool({
  name: "restore_issue",
  title: "Restore an issue",
  description: `Bring a deleted issue back from the Trash, with its key. Restoring an issue that is not deleted changes nothing. Returns { key, deleted: false }. ${UNTRUSTED}`,
  ops: ["issue.restore"],
  idempotent: true,
  input: z.object({ key: keyArg }),
  run: async (ctx, { key }) => {
    const issue = (await resolve(ctx, { issueKey: key, deleted: true })).issue!;
    await submitOps(ctx, issue.projectId, [{ kind: "issue.restore", issueId: issue.id }], "delete");
    return ok({ key: issue.key, deleted: false });
  },
});

const archiveIssue = defineTool({
  name: "archive_issue",
  title: "Archive an issue",
  description: `Archive an issue (it leaves lists but stays searchable), or unarchive it with archived: false. Returns { key, archived }. ${UNTRUSTED}`,
  ops: ["issue.archive"],
  idempotent: true,
  input: z.object({ key: keyArg, archived: archivedArg }),
  run: async (ctx, { key, archived }) => {
    const issue = (await resolve(ctx, { issueKey: key })).issue!;
    await submitOps(ctx, issue.projectId, [{ kind: "issue.archive", issueId: issue.id, archived: archived ?? true }], "delete");
    return ok({ key: issue.key, archived: archived ?? true });
  },
});

const archiveProject = defineTool({
  name: "archive_project",
  title: "Archive a project",
  description: `Archive a project (owners and admins only): it leaves the sidebar, its issues stay. archived: false unarchives. Returns { key, archived }. ${UNTRUSTED}`,
  ops: ["project.archive"],
  idempotent: true,
  input: z.object({ project: z.string().min(2).max(10).describe('A project key, e.g. "WEB".'), archived: archivedArg }),
  run: async (ctx, { project, archived }) => {
    const p = (await resolve(ctx, { projectKey: project })).project!;
    await submitOps(ctx, null, [{ kind: "project.archive", projectId: p.id, archived: archived ?? true }], "delete");
    return ok({ key: p.key, archived: archived ?? true });
  },
});

const archiveLabel = defineTool({
  name: "archive_label",
  title: "Archive a label",
  description: `Archive a label (owners and admins only): it stays on its issues but cannot be added any more. archived: false unarchives. \`label\` is its name or id. Returns { id, archived }. ${UNTRUSTED}`,
  ops: ["label.archive"],
  idempotent: true,
  input: z.object({ label: z.string().min(1).max(64), archived: archivedArg }),
  run: async (ctx, { label, archived }) => {
    const l = (await resolve(ctx, { label })).label!;
    await submitOps(ctx, null, [{ kind: "label.archive", labelId: l.id, archived: archived ?? true }], "delete");
    return ok({ id: l.id, archived: archived ?? true });
  },
});

export const DELETE_TOOLS: readonly ToolDef[] = [deleteIssue, restoreIssue, archiveIssue, archiveProject, archiveLabel] as unknown as ToolDef[];
