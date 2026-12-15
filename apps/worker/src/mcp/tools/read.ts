// The read tools (Task 3.10), scope `read`, never rate limited. Each reads through cross-project.ts, whose RPCs
// re-check the user's membership on every call: a removed member's agent reads `not_found`, as does an issue in a
// project the user cannot see. Deleted issues are never returned (`restore_issue` alone resolves one).
import { parseQuery, QUERY_MAX_LENGTH, QUERY_MAX_TERMS, SEARCH_PAGE_SIZE } from "@filigree/query";
import { z } from "zod";
import {
  issueByKey,
  listLabels,
  listMembers,
  listProjects,
  listWorkflowStates,
  searchAcrossProjects,
  type SearchFailure,
} from "../../workspace/cross-project";
import { LIST_PAGE_SIZE, ISSUE_PAGE_SIZE } from "../../workspace/reads";
import { SERVER_SEARCH_MAX_COSTLY_CLAUSES, SERVER_SEARCH_MAX_TERMS, SERVER_SEARCH_MIN_PREFIX, serverSearchGuard } from "../../workspace/search";
import { ToolError } from "../scope";
import { decodeCursor, defineTool, encodeCursor, fingerprint, ok, unwrap, UNTRUSTED, type ToolDef } from "./common";

const cursorArg = z.string().max(6_000).optional().describe("The `nextCursor` of the previous page; omit for the first page.");
const issueKeyArg = z.string().min(3).max(32).describe('The issue key, e.g. "WEB-123".');

/** A search cursor: the search's own cursor, bound to the query it pages (`q`, its fingerprint). */
const searchCursor = z.strictObject({ q: z.string().regex(/^[0-9a-f]{8}$/), c: z.string().min(1).max(4_096) });

function searchFailure(f: SearchFailure): never {
  switch (f.error) {
    case "index_building":
      throw new ToolError(
        `index_building: the full-text index is still being built (${Math.floor(f.progress * 100)}% done). Retry in a minute, or search with fields only (state:, assignee:, label:, …) meanwhile.`,
      );
    case "too_costly":
      throw new ToolError(`too_costly: ${f.message}. Reduce the label filters, issue keys and negated or or'ed text terms, then search again.`);
    case "bad_cursor":
      throw new ToolError("bad_cursor: the cursor does not fit this query; call again without it");
    case "forbidden":
      throw new ToolError("not_found: workspace not found, or you are no longer a member of it");
    case "bad_field":
      throw new ToolError("invalid: bad facet field");
  }
}

const searchIssues = defineTool({
  name: "search_issues",
  title: "Search issues",
  description: [
    `Search the issues you can see, ${SEARCH_PAGE_SIZE} a page, newest first (by relevance when the query has free text). Deleted issues are never returned; archived ones are.`,
    "Query syntax (docs/query-language.md): free words match title and description (\"quoted phrase\", prefix*), `KEY-123` finds an issue by key; fields are",
    "project:, state:, assignee:, reporter:, label:, priority: (none, urgent, high, medium, low), created:, updated:. Values are comma lists (`state: Todo, \"In Progress\"`);",
    "`me` and `empty` work as values (`assignee: me`, `label: empty`); a leading `-` negates (`-state: Done`); `or` and parentheses group; dates take",
    "`>now-7d`, `<2026-01-01`, `2026-01-01..2026-02-01`. Names match case-insensitively.",
    `Limits: ${QUERY_MAX_LENGTH} characters and ${SERVER_SEARCH_MAX_TERMS} terms, at most ${SERVER_SEARCH_MAX_COSTLY_CLAUSES} label filters, issue keys or negated/or'ed text terms, at least ${SERVER_SEARCH_MIN_PREFIX} characters before a prefix *; free-text paging stops after 500 results (\`capped\`).`,
    "Returns { issues: [{ key, id, title, stateId, assigneeId, priority, updatedAt, archived }], nextCursor, capped }. get_issue gives an issue's names, labels, comments and history; list_workflow_states and list_members name the ids.",
    UNTRUSTED,
  ].join(" "),
  ops: [],
  idempotent: true,
  input: z.object({
    query: z.string().max(QUERY_MAX_LENGTH).describe("The query; an empty string lists every issue you can see."),
    cursor: cursorArg,
  }),
  run: async (ctx, { query, cursor }) => {
    const parsed = parseQuery(query);
    if (!parsed.ok) {
      throw new ToolError(
        `invalid query: ${parsed.error.message} (at character ${parsed.error.offset}). Queries take at most ${QUERY_MAX_LENGTH} characters and ${QUERY_MAX_TERMS} terms; fix or shorten it.`,
      );
    }
    const over = serverSearchGuard(parsed.ast);
    if (over !== null) searchFailure({ error: "too_costly", ...over });
    const q = fingerprint(query);
    let inner: string | null = null;
    if (cursor !== undefined) {
      const c = decodeCursor(searchCursor, cursor);
      // A cursor from another query would page this one from the wrong place.
      if (c.q !== q) searchFailure({ error: "bad_cursor" });
      inner = c.c;
    }
    const page = await searchAcrossProjects(ctx.env, ctx.props.workspaceId, ctx.actor, parsed.ast, { projectIds: null, cursor: inner });
    if ("error" in page) searchFailure(page);
    return ok({
      issues: page.issues.map((i) => ({
        key: i.key,
        id: i.id,
        title: i.title,
        stateId: i.stateId,
        assigneeId: i.assigneeId,
        priority: i.priority,
        updatedAt: i.updatedAt,
        archived: i.archivedAt !== null,
      })),
      nextCursor: page.nextCursor === null ? null : encodeCursor({ q, c: page.nextCursor }),
      capped: page.capped,
    });
  },
});

const entryCursor = z.strictObject({ k: z.string().max(32), createdAt: z.number().int().nonnegative(), id: z.string().min(1).max(64) });

const getIssue = defineTool({
  name: "get_issue",
  title: "Get an issue",
  description: [
    `One issue by key: its fields (state, assignee and reporter named), labels, and ${ISSUE_PAGE_SIZE} comments and ${ISSUE_PAGE_SIZE} activity entries, newest first.`,
    "Pass `comments_cursor` or `activity_cursor` (the `next` of a previous answer) for older ones.",
    "An issue in a project you cannot see, or a deleted one, answers not_found. Activity `from`/`to` are JSON text: ids for state, assignee and labels (labels as id arrays).",
    UNTRUSTED,
  ].join(" "),
  ops: [],
  idempotent: true,
  input: z.object({
    key: issueKeyArg,
    comments_cursor: cursorArg,
    activity_cursor: cursorArg,
  }),
  run: async (ctx, { key, comments_cursor, activity_cursor }) => {
    const k = key.trim().toUpperCase();
    const at = (c: string | undefined) => {
      if (c === undefined) return null;
      const v = decodeCursor(entryCursor, c);
      if (v.k !== k) throw new ToolError("bad_cursor: the cursor belongs to another issue; call again without it");
      return { createdAt: v.createdAt, id: v.id };
    };
    const detail = unwrap(await issueByKey(ctx.env, ctx.props.workspaceId, ctx.props.userId, k, { comments: at(comments_cursor), activity: at(activity_cursor) }));
    const next = (n: { createdAt: number; id: string } | null) => (n === null ? null : encodeCursor({ k, ...n }));
    return ok({
      issue: detail.issue,
      comments: { items: detail.comments.items, next: next(detail.comments.next) },
      activity: { items: detail.activity.items, next: next(detail.activity.next) },
    });
  },
});

/** A list cursor: the list's position, bound to the list it pages (`t`: the tool, and the project for states). */
const listCursor = z.strictObject({ t: z.string().max(64), k: z.string().min(1).max(400) });

function listTool<A extends z.ZodRawShape>(def: {
  name: string;
  title: string;
  description: string;
  args: A;
  scopeOf: (args: z.infer<z.ZodObject<A>>) => string;
  read: (ctx: Parameters<ToolDef["run"]>[0], args: z.infer<z.ZodObject<A>>, cursor: string | null) => Promise<{ items: unknown[]; next: string | null } | { error: "not_found" | "invalid"; message: string }>;
}): ToolDef {
  return defineTool({
    name: def.name,
    title: def.title,
    description: `${def.description} ${LIST_PAGE_SIZE} a page; pass \`cursor\` (the previous \`nextCursor\`) for the next. ${UNTRUSTED}`,
    ops: [],
    idempotent: true,
    input: z.object({ ...def.args, cursor: cursorArg }),
    run: async (ctx, args) => {
      const cursor = (args as { cursor?: string }).cursor;
      const t = `${def.name}:${def.scopeOf(args as z.infer<z.ZodObject<A>>)}`;
      let at: string | null = null;
      if (cursor !== undefined) {
        const c = decodeCursor(listCursor, cursor);
        if (c.t !== t) throw new ToolError("bad_cursor: the cursor belongs to another list; call again without it");
        at = c.k;
      }
      const page = unwrap(await def.read(ctx, args as z.infer<z.ZodObject<A>>, at));
      return ok({ items: page.items, nextCursor: page.next === null ? null : encodeCursor({ t, k: page.next }) });
    },
  }) as unknown as ToolDef;
}

const listProjectsTool = listTool({
  name: "list_projects",
  title: "List projects",
  description: "The projects you can see, by key: { items: [{ id, key, name, visibility, archived }], nextCursor }.",
  args: {},
  scopeOf: () => "",
  read: (ctx, _args, cursor) => listProjects(ctx.env, ctx.props.workspaceId, ctx.props.userId, cursor),
});

const listLabelsTool = listTool({
  name: "list_labels",
  title: "List labels",
  description: "The workspace's labels, by name: { items: [{ id, name, color, archived }], nextCursor }. Archived labels stay on their issues but cannot be added.",
  args: {},
  scopeOf: () => "",
  read: (ctx, _args, cursor) => listLabels(ctx.env, ctx.props.workspaceId, ctx.props.userId, cursor),
});

const listMembersTool = listTool({
  name: "list_members",
  title: "List members",
  description: "The workspace's members, by user id: { items: [{ id, name, role }], nextCursor }. Use an id (or a unique name, or \"me\") as an assignee.",
  args: {},
  scopeOf: () => "",
  read: (ctx, _args, cursor) => listMembers(ctx.env, ctx.props.workspaceId, ctx.props.userId, cursor),
});

const listStatesTool = listTool({
  name: "list_workflow_states",
  title: "List workflow states",
  description:
    "The workflow states of one project (`project`, its key) or of every project you can see, by project and position: { items: [{ id, name, category, position, projectKey }], nextCursor }. Categories: backlog, unstarted, started, completed, canceled.",
  args: { project: z.string().min(2).max(10).optional().describe('A project key, e.g. "WEB".') },
  scopeOf: (a) => (a.project ?? "").toUpperCase(),
  read: (ctx, args, cursor) => listWorkflowStates(ctx.env, ctx.props.workspaceId, ctx.props.userId, args.project ?? null, cursor),
});

export const READ_TOOLS: readonly ToolDef[] = [
  searchIssues as unknown as ToolDef,
  getIssue as unknown as ToolDef,
  listProjectsTool,
  listLabelsTool,
  listMembersTool,
  listStatesTool,
];
