// The write tools (Task 3.10), scope `write`, each charged once to the agent's write limit (60 a minute, decision
// 0008). Names (project keys, state names, label names, members) are resolved first with one `lookup` RPC, which
// re-checks membership; the transaction then goes through `submit` → apply, which checks the user's role (a viewer's
// agent is refused) and refuses a removed member.
import { ISSUE_INDEXED_MAX_BYTES, TX_MAX_CREATES, TX_MAX_INDEXED_BYTES_SEVERAL, TX_MAX_OPS, type Op } from "@filigree/sync";
import { commentBody, issueDescription, issueTextError, issueTitle, LABEL_COLORS, labelName, projectKey, projectName, projectVisibility, type IssuePatch } from "@filigree/domain";
import { z } from "zod";
import { lookup, moveIssue } from "../../workspace/cross-project";
import type { IssueRef, Resolved, StateRef } from "../../workspace/reads";
import { ToolError } from "../scope";
import { CHARGE_MAX } from "../rate-limit";
import { assertDeclared, buildTransaction, chunkOps, defineTool, ok, submitOps, unwrap, UNTRUSTED, uuidv7, type ToolContext, type ToolDef } from "./common";

const PRIORITY_NAMES = ["none", "urgent", "high", "medium", "low"] as const;
const priorityArg = z
  .union([z.enum(PRIORITY_NAMES), z.number().int().min(0).max(4)])
  .describe("none, urgent, high, medium or low (or 0-4 in that order).");
const priorityOf = (p: (typeof PRIORITY_NAMES)[number] | number): 0 | 1 | 2 | 3 | 4 =>
  (typeof p === "number" ? p : PRIORITY_NAMES.indexOf(p)) as 0 | 1 | 2 | 3 | 4;

const projectKeyArg = z.string().min(2).max(10).describe('A project key, e.g. "WEB".');
const stateArg = z.string().min(1).max(100).describe('A workflow state name of the issue\'s project, e.g. "In Progress" (list_workflow_states lists them).');
const assigneeArg = z.string().min(1).max(200).describe('A member: "me", a user id, or a member\'s unique name (list_members).');
const labelsArg = z.array(z.string().min(1).max(64)).max(TX_MAX_OPS).describe("Label names (or ids); list_labels lists them.");

/** The lookup, with a refusal as a tool error. */
async function resolve(ctx: ToolContext, q: Parameters<typeof lookup>[3]): Promise<Resolved> {
  return unwrap(await lookup(ctx.env, ctx.props.workspaceId, ctx.props.userId, q));
}

/** The state named `name` (case-insensitive) among `states`, or a tool error that lists them. */
function stateNamed(states: readonly StateRef[], name: string, projectKey: string): StateRef {
  const want = name.trim().toLowerCase();
  const found = states.find((s) => s.name.toLowerCase() === want);
  if (found === undefined) throw new ToolError(`not_found: project ${projectKey} has no state "${name}" (it has: ${states.map((s) => s.name).join(", ")})`);
  return found;
}

/** Where a moved issue lands when no state is named: the same name, else the same category, else the first unstarted state. */
function mappedState(current: StateRef | null, states: readonly StateRef[]): StateRef {
  const byName = current === null ? undefined : states.find((s) => s.name.toLowerCase() === current.name.toLowerCase());
  const byCategory = current === null ? undefined : states.find((s) => s.category === current.category);
  const fallback = states.find((s) => s.category === "unstarted") ?? states[0];
  const state = byName ?? byCategory ?? fallback;
  if (state === undefined) throw new ToolError("invalid: the target project has no workflow states");
  return state;
}

const newIssue = z.object({
  title: issueTitle.describe("1-255 characters."),
  description: issueDescription.optional().describe(`Markdown; with the title at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes (UTF-8).`),
  state: stateArg.optional(),
  assignee: assigneeArg.optional(),
  labels: z.array(z.string().min(1).max(64)).max(TX_MAX_OPS - 1).optional().describe("Label names (or ids); list_labels lists them."),
  priority: priorityArg.optional(),
});

const createIssue = defineTool({
  name: "create_issue",
  title: "Create issues",
  description: [
    `Create 1 to ${TX_MAX_CREATES} issues in one project, in one atomic transaction when their titles and descriptions total at most ${TX_MAX_INDEXED_BYTES_SEVERAL} bytes (UTF-8). With more text the call is split, each issue with long text in a transaction of its own and its labels in the next (each atomic, together not), up to ${CHARGE_MAX} transactions a call; a call that needs more is refused before anything is sent: send fewer issues per call. Each gets the next key of the project (returned).`,
    `One issue's title and description together hold at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes.`,
    `The issues and their labels together take at most ${TX_MAX_OPS} operations (one per issue plus one per label): ${TX_MAX_CREATES} issues leave room for ${TX_MAX_OPS - TX_MAX_CREATES} labels in all. For more issues, call again.`,
    "Without a state an issue starts in the project's first unstarted state (Todo). Returns { created: [{ key, id }] }.",
    UNTRUSTED,
  ].join(" "),
  ops: ["issue.create", "issue.addLabel"],
  input: z.object({ project: projectKeyArg, issues: z.array(newIssue).min(1).max(TX_MAX_CREATES) }),
  run: async (ctx, { project, issues }) => {
    // `TX_MAX_CREATES` issues and `TX_MAX_OPS` ops at most, checked before any request; `submitOps` splits by text
    // (`TX_MAX_INDEXED_BYTES_SEVERAL`, `chunkOps`).
    const opCount = issues.reduce((n, i) => n + 1 + new Set(i.labels ?? []).size, 0);
    if (opCount > TX_MAX_OPS) {
      throw new ToolError(`invalid: these issues and labels need ${opCount} operations; at most ${TX_MAX_OPS} fit in one call (${issues.length} issues leave room for ${TX_MAX_OPS - issues.length} labels)`);
    }
    // The domain's cap on one issue's text, with its message (the web app says the same), before any request.
    for (const i of issues) {
      const tooLong = issueTextError(i.title, i.description ?? "");
      if (tooLong !== null) throw new ToolError(`invalid: "${i.title.slice(0, 60)}": ${tooLong}`);
    }
    const labelNames = [...new Set(issues.flatMap((i) => i.labels ?? []))];
    const assignees = [...new Set(issues.flatMap((i) => (i.assignee === undefined ? [] : [i.assignee])))];
    const r = await resolve(ctx, {
      projectKey: project,
      states: issues.some((i) => i.state !== undefined),
      ...(labelNames.length > 0 ? { labels: labelNames } : {}),
      ...(assignees.length > 0 ? { assignees } : {}),
    });
    const p = r.project!;
    const labelId = new Map(labelNames.map((n, i) => [n, r.labels![i]!.id]));
    const assigneeId = new Map(assignees.map((a, i) => [a, r.assigneeIds![i]!]));
    const ops: Op[] = [];
    for (const i of issues) {
      const issueId = uuidv7();
      ops.push({
        kind: "issue.create",
        issueId,
        projectId: p.id,
        title: i.title,
        ...(i.description !== undefined ? { description: i.description } : {}),
        ...(i.state !== undefined ? { stateId: stateNamed(r.states ?? [], i.state, p.key).id } : {}),
        ...(i.assignee !== undefined ? { assigneeId: assigneeId.get(i.assignee)! } : {}),
        ...(i.priority !== undefined ? { priority: priorityOf(i.priority) } : {}),
      });
      for (const name of new Set(i.labels ?? [])) ops.push({ kind: "issue.addLabel", issueId, labelId: labelId.get(name)! });
    }
    // The transactions this call needs, known before any is sent (`chunkOps`, the server's caps): more than one charge
    // takes is refused here, in words that say what to reduce, never as the object's bare `a charge of N`.
    const planned = chunkOps(ops).length;
    if (planned > CHARGE_MAX) {
      throw new ToolError(
        `invalid: too much text for one call: send fewer issues per call (these ${issues.length} issues would need ${planned} transactions, an issue with more than ${TX_MAX_INDEXED_BYTES_SEVERAL} bytes of title and description goes alone and its labels after it; at most ${CHARGE_MAX} a call)`,
      );
    }
    const applied = await submitOps(ctx, p.id, ops, "write");
    return ok({ created: applied.flatMap((a) => a.created.map((c) => ({ key: c.key, id: c.issueId }))) });
  },
});

const updateIssue = defineTool({
  name: "update_issue",
  title: "Update an issue",
  description: [
    "Change an issue's fields. Only the fields given change. `labels` is the issue's whole new label set (labels not listed are removed); `assignee: null` unassigns.",
    "`state` is a state name of the issue's project (of the target project when moving).",
    "`project` moves the issue to another project: it keeps its id and gets a new key there (returned); its comments, labels and history move with it, and without `state` it takes the state of the same name (or category).",
    "A move and the other changes are two transactions, not atomic: if the second fails, the issue has moved but its fields have not changed (the error says so).",
    "A title or description change goes in a transaction of its own, so with label changes (or other fields after a move) the call is not atomic either: the error says how many were applied.",
    `At most ${TX_MAX_OPS - 1} label changes in one call. Returns { key, id, moved }.`,
    UNTRUSTED,
  ].join(" "),
  ops: ["issue.update", "issue.addLabel", "issue.removeLabel", "issue.move"],
  input: z.object({
    key: z.string().min(3).max(32).describe('The issue key, e.g. "WEB-123".'),
    title: issueTitle.optional(),
    description: issueDescription.optional().describe(`Markdown; with the title at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes (UTF-8).`),
    state: stateArg.optional(),
    assignee: assigneeArg.nullable().optional(),
    labels: labelsArg.optional(),
    priority: priorityArg.optional(),
    project: projectKeyArg.optional().describe("Move the issue to this project (its key)."),
  }),
  run: async (ctx, args) => {
    const r = await resolve(ctx, {
      issueKey: args.key,
      ...(args.project !== undefined ? { projectKey: args.project } : {}),
      states: args.state !== undefined || args.project !== undefined,
      ...(args.labels !== undefined ? { labels: args.labels } : {}),
      ...(args.assignee != null ? { assignees: [args.assignee] } : {}),
    });
    const issue: IssueRef = r.issue!;
    const moving = r.project !== undefined && r.project.id !== issue.projectId;
    const projectId = moving ? r.project!.id : issue.projectId;
    const projectKeyNow = moving ? r.project!.key : issue.projectKey;
    const state = args.state === undefined ? undefined : stateNamed(r.states ?? [], args.state, projectKeyNow);

    const patch: IssuePatch = {};
    if (args.title !== undefined) patch.title = args.title;
    if (args.description !== undefined) patch.description = args.description;
    if (state !== undefined && !moving) patch.stateId = state.id;
    if (args.assignee !== undefined) patch.assigneeId = args.assignee === null ? null : r.assigneeIds![0]!;
    if (args.priority !== undefined) patch.priority = priorityOf(args.priority);
    const ops: Op[] = Object.keys(patch).length > 0 ? [{ kind: "issue.update", issueId: issue.id, patch }] : [];
    if (r.labels !== undefined) {
      // A set: only the difference is sent. A concurrent label change since the lookup is benign (both ops are
      // no-ops when the label is already on, or already off).
      const want = new Set(r.labels.map((l) => l.id));
      const have = new Set(issue.labelIds);
      for (const id of want) if (!have.has(id)) ops.push({ kind: "issue.addLabel", issueId: issue.id, labelId: id });
      for (const id of have) if (!want.has(id)) ops.push({ kind: "issue.removeLabel", issueId: issue.id, labelId: id });
    }
    if (ops.length > TX_MAX_OPS) throw new ToolError(`invalid: this update needs ${ops.length} operations; at most ${TX_MAX_OPS} fit in one call (change fewer labels at once)`);
    if (ops.length === 0 && !moving) {
      return ok({ key: issue.key, id: issue.id, moved: false, unchanged: true });
    }

    let key = issue.key;
    if (moving) {
      const stateId = (state ?? mappedState(issue.state, r.states ?? [])).id;
      const tx = buildTransaction(null, [{ kind: "issue.move", issueId: issue.id, toProjectId: projectId, stateId }]);
      assertDeclared(ctx, tx.ops);
      // The move takes the charge for every transaction of the call: itself and the field update's (`chunkOps`: a text change
      // goes alone, so up to 3).
      const moved = await moveIssue(ctx.env, ctx.props.workspaceId, ctx.actor, tx, { limit: "write", count: 1 + chunkOps(ops).length });
      if (!moved.ok) throw new ToolError(`${moved.code}: ${moved.message}`);
      const inserted = moved.changes.find((c) => c.entity === "issue" && c.action === "insert");
      if (inserted !== undefined) key = `${projectKeyNow}-${String(inserted.data.number)}`;
    }
    if (ops.length > 0) {
      try {
        await submitOps(ctx, projectId, ops, moving ? null : "write");
      } catch (e) {
        if (moving && e instanceof ToolError) throw new ToolError(`${e.message} (the issue was moved to ${key}, but its other fields were not changed)`);
        throw e;
      }
    }
    return ok({ key, id: issue.id, moved: moving });
  },
});

const addComment = defineTool({
  name: "add_comment",
  title: "Comment on an issue",
  description: `Add a comment (Markdown) to an issue. It shows as yours, "via" this agent. Returns { id, key }. ${UNTRUSTED}`,
  ops: ["comment.create"],
  input: z.object({ key: z.string().min(3).max(32).describe('The issue key, e.g. "WEB-123".'), body: commentBody }),
  run: async (ctx, { key, body }) => {
    const issue = (await resolve(ctx, { issueKey: key })).issue!;
    const commentId = uuidv7();
    await submitOps(ctx, issue.projectId, [{ kind: "comment.create", commentId, issueId: issue.id, body }], "write");
    return ok({ id: commentId, key: issue.key });
  },
});

const createProject = defineTool({
  name: "create_project",
  title: "Create a project",
  description: `Create a project (owners and admins only). \`key\` is 2-10 capitals and digits starting with a letter (issue keys become KEY-1, KEY-2, …); it must be unused. A private project is seen only by its members, owners and admins. Returns { id, key }. ${UNTRUSTED}`,
  ops: ["project.create"],
  input: z.object({
    key: projectKey.describe('2-10 capitals and digits, e.g. "API".'),
    name: projectName,
    visibility: projectVisibility.optional().describe("workspace (default) or private."),
    color: z.enum(LABEL_COLORS).optional(),
  }),
  run: async (ctx, { key, name, visibility, color }) => {
    const projectId = uuidv7();
    await submitOps(ctx, null, [{ kind: "project.create", projectId, key, name, visibility: visibility ?? "workspace", ...(color !== undefined ? { color } : {}) }], "write");
    return ok({ id: projectId, key });
  },
});

const updateProject = defineTool({
  name: "update_project",
  title: "Update a project",
  description: `Rename a project, change its key (existing issue keys change with it), its visibility or its colour (owners and admins only). Returns { id, key }. ${UNTRUSTED}`,
  ops: ["project.update"],
  input: z.object({
    project: projectKeyArg,
    key: projectKey.optional(),
    name: projectName.optional(),
    visibility: projectVisibility.optional(),
    color: z.enum(LABEL_COLORS).optional(),
  }),
  run: async (ctx, { project, key, name, visibility, color }) => {
    const patch = { ...(key !== undefined ? { key } : {}), ...(name !== undefined ? { name } : {}), ...(visibility !== undefined ? { visibility } : {}), ...(color !== undefined ? { color } : {}) };
    if (Object.keys(patch).length === 0) throw new ToolError("invalid: give at least one of key, name, visibility, color");
    const p = (await resolve(ctx, { projectKey: project })).project!;
    await submitOps(ctx, null, [{ kind: "project.update", projectId: p.id, patch }], "write");
    return ok({ id: p.id, key: key ?? p.key });
  },
});

const createLabel = defineTool({
  name: "create_label",
  title: "Create a label",
  description: `Create a workspace label (names are unique, ignoring case). Returns { id, name }. ${UNTRUSTED}`,
  ops: ["label.create"],
  input: z.object({ name: labelName, color: z.enum(LABEL_COLORS).optional().describe("Default grey.") }),
  run: async (ctx, { name, color }) => {
    const labelId = uuidv7();
    await submitOps(ctx, null, [{ kind: "label.create", labelId, name, color: color ?? "grey" }], "write");
    return ok({ id: labelId, name });
  },
});

const updateLabel = defineTool({
  name: "update_label",
  title: "Update a label",
  description: `Rename a label or change its colour (owners and admins only). \`label\` is its current name or id. Returns { id, name }. ${UNTRUSTED}`,
  ops: ["label.update"],
  input: z.object({ label: z.string().min(1).max(64), name: labelName.optional(), color: z.enum(LABEL_COLORS).optional() }),
  run: async (ctx, { label, name, color }) => {
    if (name === undefined && color === undefined) throw new ToolError("invalid: give a new name or color");
    const l = (await resolve(ctx, { label })).label!;
    await submitOps(ctx, null, [{ kind: "label.update", labelId: l.id, patch: { ...(name !== undefined ? { name } : {}), ...(color !== undefined ? { color } : {}) } }], "write");
    return ok({ id: l.id, name: name ?? l.name });
  },
});

export const WRITE_TOOLS: readonly ToolDef[] = [createIssue, updateIssue, addComment, createProject, updateProject, createLabel, updateLabel] as unknown as ToolDef[];
