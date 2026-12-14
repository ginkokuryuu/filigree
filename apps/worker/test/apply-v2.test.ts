// Task 2.1: priorities, labels, comments and activity in the write path.
import { env, runInDurableObject } from "cloudflare:test";
import type { Role, WorkflowStateCategory } from "@filigree/domain";
import {
  ISSUE_UPDATE_ALL_FIELDS_BUDGET,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { applyTransaction, type MirrorRow } from "../src/workspace/apply";
import { workspaceStub } from "../src/workspace/cross-project";
import type { WorkspaceObject } from "../src/workspace/object";
import { createWorkspace, okSubmit, openSocket, signIn, submit, type Stub } from "./helpers";

const as = (userId: string, via: string | null = null): Actor => ({ userId, via });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

type Ws = {
  stub: Stub;
  workspaceId: string;
  projectId: string;
  owner: string;
  states: Record<WorkflowStateCategory, string>;
};

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const stub = workspaceStub(env, workspaceId);
  const states = await runInDurableObject(stub, async (_instance, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ id: string; category: string }>("SELECT id, category FROM workflow_states WHERE project_id = ?", projectId)
        .toArray()
        .map((r) => [r.category, r.id]),
    ) as Record<WorkflowStateCategory, string>,
  );
  return { stub, workspaceId, projectId, owner, states };
}

/** Test-only member insert (no sync_log). */
async function addMember(stub: Stub, userId: string, role: Role): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, NULL, 0)", userId, role, userId);
  });
}

const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });
const createIssue = (projectId: string, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}) =>
  ({ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "An issue", ...extra }) as Extract<
    Op,
    { kind: "issue.create" }
  >;
const labelCreate = (name: string, color: "red" | "blue" | "grey" = "red") =>
  ({ kind: "label.create", labelId: crypto.randomUUID(), name, color }) as Extract<Op, { kind: "label.create" }>;
const commentCreate = (issueId: string, body = "A comment") =>
  ({ kind: "comment.create", commentId: crypto.randomUUID(), issueId, body }) as Extract<Op, { kind: "comment.create" }>;

async function newIssue(ws: Ws, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}): Promise<string> {
  const op = createIssue(ws.projectId, extra);
  await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, op));
  return op.issueId;
}

async function newLabel(ws: Ws, name = uid("label")): Promise<string> {
  const op = labelCreate(name);
  await okSubmit(ws.stub, as(ws.owner), tx(null, op));
  return op.labelId;
}

type ActivityRow = { issue_id: string; project_id: string; actor: string; field: string; from_value: string | null; to_value: string | null; created_at: number };

async function activityOf(ws: Ws, issueId: string): Promise<ActivityRow[]> {
  return runInDurableObject(ws.stub, async (_instance, state) =>
    state.storage.sql
      .exec<ActivityRow>(
        "SELECT issue_id, project_id, actor, field, from_value, to_value, created_at FROM activity WHERE issue_id = ? ORDER BY created_at, field",
        issueId,
      )
      .toArray(),
  );
}

async function rows(ws: Ws, query: string, ...bindings: SqlStorageValue[]): Promise<Record<string, SqlStorageValue>[]> {
  return runInDurableObject(ws.stub, async (_instance, state) => state.storage.sql.exec(query, ...bindings).toArray());
}

async function maxSyncId(ws: Ws): Promise<number> {
  const [r] = await rows(ws, "SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log");
  return Number(r!.s);
}

describe("apply, Task 2.1", () => {
  it("update writes one activity row per changed field", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws, { title: "Before" });
    expect(await activityOf(ws, issueId)).toEqual([]); // issue.create writes no activity row
    await addMember(ws.stub, "u-a", "member");

    const r = await okSubmit(
      ws.stub,
      as("u-a", "Claude Code"),
      tx(ws.projectId, {
        kind: "issue.update",
        issueId,
        // `title` is set to its current value: patched, but not changed.
        patch: { title: "Before", description: "New text", stateId: ws.states.started, assigneeId: ws.owner, priority: 2 },
      }),
    );
    const at = (r.changes[0]!.data as { updatedAt: number }).updatedAt;
    const actor = JSON.stringify({ userId: "u-a", via: "Claude Code" });
    const line = (field: string, from: string | null, to: string | null): ActivityRow => ({
      issue_id: issueId,
      project_id: ws.projectId,
      actor,
      field,
      from_value: from,
      to_value: to,
      created_at: at,
    });
    expect(await activityOf(ws, issueId)).toEqual([
      line("assigneeId", "null", JSON.stringify(ws.owner)),
      line("description", null, null), // the text is not copied into activity
      line("priority", "0", "2"),
      line("stateId", JSON.stringify(ws.states.unstarted), JSON.stringify(ws.states.started)),
    ]);
    // The log keeps the patch as sent (last write wins per field), whatever activity recorded.
    expect(Object.keys(r.changes[0]!.data).sort()).toEqual(["assigneeId", "description", "priority", "stateId", "title", "updatedAt"]);
  });

  it("priority is created, updated and validated", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws, { priority: 1 });
    expect(await rows(ws, "SELECT priority FROM issues WHERE id = ?", issueId)).toEqual([{ priority: 1 }]);
    const defaulted = await newIssue(ws);
    expect(await rows(ws, "SELECT priority FROM issues WHERE id = ?", defaulted)).toEqual([{ priority: 0 }]);
    const bad = await submit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { priority: 7 as 1 } }));
    expect(bad).toMatchObject({ ok: false, code: "invalid", message: expect.stringContaining("ops.0.patch.priority") });
  });

  it("labels: create, rename, recolour, unique names, permissions and the mirror hook", async () => {
    const ws = await setup();
    await addMember(ws.stub, "u-member", "member");
    await addMember(ws.stub, "u-viewer", "viewer");

    // A member creates a label inline (issue.write); a viewer cannot.
    const bug = labelCreate("Bug");
    const created = await okSubmit(ws.stub, as("u-member"), tx(null, bug));
    expect(created.changes).toEqual([
      expect.objectContaining({
        entity: "label",
        entityId: bug.labelId,
        projectId: null,
        action: "insert",
        data: { id: bug.labelId, name: "Bug", color: "red", archivedAt: null },
      }),
    ]);
    expect(await submit(ws.stub, as("u-viewer"), tx(null, labelCreate("Other")))).toMatchObject({ ok: false, code: "forbidden" });

    // Names are unique case-insensitively, on create and on rename.
    expect(await submit(ws.stub, as(ws.owner), tx(null, labelCreate(" bUG ")))).toMatchObject({ ok: false, code: "conflict" });
    const feature = labelCreate("Feature", "blue");
    await okSubmit(ws.stub, as(ws.owner), tx(null, feature));
    const rename = (labelId: string, name: string): Op => ({ kind: "label.update", labelId, patch: { name } });
    expect(await submit(ws.stub, as(ws.owner), tx(null, rename(feature.labelId, "BUG")))).toMatchObject({ ok: false, code: "conflict" });
    // Changing only the case of its own name is fine.
    await okSubmit(ws.stub, as(ws.owner), tx(null, rename(bug.labelId, "BUG")));

    // label.update needs project.manage: a member cannot rename.
    expect(await submit(ws.stub, as("u-member"), tx(null, rename(bug.labelId, "Defect")))).toMatchObject({ ok: false, code: "forbidden" });
    const recolour = await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "label.update", labelId: bug.labelId, patch: { color: "grey" } }));
    expect(recolour.changes).toEqual([
      expect.objectContaining({ entity: "label", entityId: bug.labelId, projectId: null, action: "update", data: { color: "grey" } }),
    ]);
    expect(await submit(ws.stub, as(ws.owner), tx(null, rename(crypto.randomUUID(), "Nope")))).toMatchObject({ ok: false, code: "not_found" });
    expect(await submit(ws.stub, as(ws.owner), tx(null, { ...labelCreate("Again"), labelId: bug.labelId }))).toMatchObject({
      ok: false,
      code: "conflict",
    });
    expect(await rows(ws, "SELECT id, name, color, archived_at FROM labels ORDER BY name")).toEqual([
      { id: bug.labelId, name: "BUG", color: "grey", archived_at: null },
      { id: feature.labelId, name: "Feature", color: "blue", archived_at: null },
    ]);

    // Workspace-scope apply reports the mirrored table it wrote (rule 6), and only on success.
    await runInDurableObject<WorkspaceObject, void>(ws.stub, (_instance, state) => {
      const seen: MirrorRow[] = [];
      const ok = applyTransaction(state.storage, as(ws.owner), tx(null, labelCreate("Docs")), Date.now(), (r) => seen.push(...r));
      expect(ok.ok).toBe(true);
      expect(seen).toEqual([{ table: "labels", labelId: expect.any(String) }]);
      const failed: MirrorRow[] = [];
      const bad = tx(null, labelCreate("Docs2"), rename(crypto.randomUUID(), "x"));
      expect(applyTransaction(state.storage, as(ws.owner), bad, Date.now(), (r) => failed.push(...r))).toMatchObject({ ok: false });
      expect(failed).toEqual([]);
    });
  });

  it("addLabel and removeLabel link labels, bump the issue and record activity", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const add = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId }));
    const now = (add.changes[0]!.data as { updatedAt: number }).updatedAt;
    // Two changes per op: the issue's updatedAt first, then the link.
    expect(add.changes.map((c) => [c.entity, c.entityId, c.projectId, c.action, c.data])).toEqual([
      ["issue", issueId, ws.projectId, "update", { updatedAt: now }],
      ["issue_label", `${issueId}\u0000${labelId}`, ws.projectId, "insert", { issueId, labelId, projectId: ws.projectId }],
    ]);
    expect(await rows(ws, "SELECT updated_at FROM issues WHERE id = ?", issueId)).toEqual([{ updated_at: now }]);

    const remove = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.removeLabel", issueId, labelId }));
    expect(remove.changes.map((c) => [c.entity, c.action, c.data])).toEqual([
      ["issue", "update", { updatedAt: expect.any(Number) }],
      ["issue_label", "delete", {}],
    ]);
    expect(await rows(ws, "SELECT * FROM issue_labels")).toEqual([]);
    // Label IDs, never names (rule 7).
    expect((await activityOf(ws, issueId)).map((a) => [a.field, a.from_value, a.to_value])).toEqual([
      ["labels", "[]", JSON.stringify([labelId])],
      ["labels", JSON.stringify([labelId]), "[]"],
    ]);

    // The label must exist and not be archived; the issue must be in the transaction's project.
    const unknown = await submit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId: crypto.randomUUID() }));
    expect(unknown).toMatchObject({ ok: false, code: "invalid" });
    await runInDurableObject(ws.stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE labels SET archived_at = 1 WHERE id = ?", labelId);
    });
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId }))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(
      await submit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId: crypto.randomUUID(), labelId })),
    ).toMatchObject({ ok: false, code: "not_found" });
  });

  it("removing a label that is not on the issue is a no-op, not an error", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const before = await rows(ws, "SELECT updated_at FROM issues WHERE id = ?", issueId);
    const r = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.removeLabel", issueId, labelId }));
    expect(r.changes).toEqual([]);
    expect(r.rowsWritten).toBe(1); // its applied_tx row only
    expect(await rows(ws, "SELECT updated_at FROM issues WHERE id = ?", issueId)).toEqual(before);
    expect(await activityOf(ws, issueId)).toEqual([]);
    // Adding a label twice is a no-op the second time, too.
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId }));
    const again = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId }));
    expect(again.changes).toEqual([]);
    expect(await activityOf(ws, issueId)).toHaveLength(1);
  });

  it("a no-op transaction is acked and replays", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const noop = tx(ws.projectId, { kind: "issue.removeLabel", issueId, labelId });
    const current = await maxSyncId(ws);
    const first = await okSubmit(ws.stub, as(ws.owner), noop);
    expect(first).toMatchObject({ syncId: current, changes: [], replay: false, rowsWritten: 1 });
    await newIssue(ws); // the log moves on
    const again = await okSubmit(ws.stub, as(ws.owner), noop);
    expect(again).toMatchObject({ syncId: current, changes: [], replay: true, rowsWritten: 0 });

    // Over the socket: an ack at the log's end, not a reject internal.
    const { cookie } = await signIn(ws.owner);
    const sock = await openSocket(ws.workspaceId, cookie);
    const end = await maxSyncId(ws);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.workspaceId, lastSyncId: end });
    await sock.next((m) => m.t === "caught-up");
    const socketNoop = tx(ws.projectId, { kind: "issue.removeLabel", issueId, labelId });
    sock.send({ t: "tx", tx: socketNoop });
    expect(await sock.next((m) => m.t === "ack" || m.t === "reject")).toEqual({ t: "ack", txId: socketNoop.id, syncId: end, created: [] });
    sock.close();
  });

  it("comments: create bumps the issue, only the author edits", async () => {
    const ws = await setup();
    await addMember(ws.stub, "u-a", "member");
    await addMember(ws.stub, "u-b", "admin");
    const issueId = await newIssue(ws);
    const c = commentCreate(issueId, "First!");
    const r = await okSubmit(ws.stub, as("u-a", "Claude Code"), tx(ws.projectId, c));
    const now = (r.changes[0]!.data as { updatedAt: number }).updatedAt;
    expect(r.changes.map((ch) => [ch.entity, ch.entityId, ch.projectId, ch.action, ch.data])).toEqual([
      ["issue", issueId, ws.projectId, "update", { updatedAt: now }],
      [
        "comment",
        c.commentId,
        ws.projectId,
        "insert",
        { id: c.commentId, issueId, projectId: ws.projectId, authorId: "u-a", via: "Claude Code", body: "First!", createdAt: now, updatedAt: now },
      ],
    ]);
    expect(await submit(ws.stub, as("u-a"), tx(ws.projectId, c))).toMatchObject({ ok: false, code: "conflict" });
    expect(await submit(ws.stub, as("u-a"), tx(ws.projectId, commentCreate(crypto.randomUUID())))).toMatchObject({
      ok: false,
      code: "not_found",
    });
  });

  it("only the comment author can edit a comment", async () => {
    const ws = await setup();
    await addMember(ws.stub, "u-a", "member");
    await addMember(ws.stub, "u-b", "member");
    const issueId = await newIssue(ws);
    const c = commentCreate(issueId, "Original");
    await okSubmit(ws.stub, as("u-a"), tx(ws.projectId, c));
    const edit = (body: string): Op => ({ kind: "comment.update", commentId: c.commentId, body });

    for (const other of ["u-b", ws.owner]) {
      expect(await submit(ws.stub, as(other), tx(ws.projectId, edit("Hijacked")))).toMatchObject({ ok: false, code: "forbidden" });
    }
    const r = await okSubmit(ws.stub, as("u-a"), tx(ws.projectId, edit("Edited")));
    expect(r.changes).toEqual([
      expect.objectContaining({
        entity: "comment",
        entityId: c.commentId,
        action: "update",
        data: { body: "Edited", updatedAt: expect.any(Number) },
      }),
    ]);
    expect(await rows(ws, "SELECT body FROM comments WHERE id = ?", c.commentId)).toEqual([{ body: "Edited" }]);
    const missing: Op = { kind: "comment.update", commentId: crypto.randomUUID(), body: "x" };
    expect(await submit(ws.stub, as("u-a"), tx(ws.projectId, missing))).toMatchObject({ ok: false, code: "not_found" });
    // A viewer edits nothing, even their own words from before a downgrade.
    await runInDurableObject(ws.stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE members SET role = 'viewer' WHERE user_id = 'u-a'");
    });
    expect(await submit(ws.stub, as("u-a"), tx(ws.projectId, edit("Late")))).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("rows written stay in budget", async () => {
    const ws = await setup();
    const measured: Record<string, number> = {};
    const check = async (name: string, budget: number, t: Transaction, actor = as(ws.owner)) => {
      const r = await okSubmit(ws.stub, actor, t);
      expect(r.changes.length + r.created.length, name).toBeGreaterThan(0); // never a no-op here
      measured[name] = r.rowsWritten;
      expect(r.rowsWritten, name).toBeLessThanOrEqual(budget);
      return r;
    };

    const c = createIssue(ws.projectId);
    await check("issue.create", ROWS_WRITTEN_BUDGET["issue.create"], tx(ws.projectId, c));
    const issueId = c.issueId;
    const patches: Record<string, Extract<Op, { kind: "issue.update" }>["patch"]> = {
      title: { title: "New title" },
      description: { description: "New description" },
      stateId: { stateId: ws.states.started },
      assigneeId: { assigneeId: ws.owner },
      priority: { priority: 3 },
    };
    for (const [field, patch] of Object.entries(patches)) {
      await check(`issue.update ${field}`, ROWS_WRITTEN_BUDGET["issue.update"], tx(ws.projectId, { kind: "issue.update", issueId, patch }));
    }
    await check(
      "issue.update all fields",
      ISSUE_UPDATE_ALL_FIELDS_BUDGET,
      tx(ws.projectId, {
        kind: "issue.update",
        issueId,
        patch: { title: "T", description: "D", stateId: ws.states.completed, assigneeId: null, priority: 1 },
      }),
    );

    const label = labelCreate("Budget");
    await check("label.create", ROWS_WRITTEN_BUDGET["label.create"], tx(null, label));
    await check("label.update", ROWS_WRITTEN_BUDGET["label.update"], tx(null, { kind: "label.update", labelId: label.labelId, patch: { name: "Budgets" } }));
    await check("issue.addLabel", ROWS_WRITTEN_BUDGET["issue.addLabel"], tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId: label.labelId }));
    await check(
      "issue.removeLabel",
      ROWS_WRITTEN_BUDGET["issue.removeLabel"],
      tx(ws.projectId, { kind: "issue.removeLabel", issueId, labelId: label.labelId }),
    );
    for (const length of [150, 10_000]) {
      const comment = commentCreate(issueId, "c".repeat(length));
      await check(`comment.create ${length}`, ROWS_WRITTEN_BUDGET["comment.create"], tx(ws.projectId, comment));
      await check(
        `comment.update ${length}`,
        ROWS_WRITTEN_BUDGET["comment.update"],
        tx(ws.projectId, { kind: "comment.update", commentId: comment.commentId, body: "e".repeat(length) }),
      );
    }
    // Exactly decision 0003's per-statement counts, with Task 3.4's FTS rows: the insert trigger's index write
    // on create (+1), the update trigger's delete and insert on a title or description change (+2, once per
    // statement however many of the two change). Other fields never touch the index.
    expect(measured).toEqual({
      "issue.create": 10,
      "issue.update title": 7,
      "issue.update description": 7,
      "issue.update stateId": 7,
      "issue.update assigneeId": 7,
      "issue.update priority": 5,
      "issue.update all fields": 13,
      "label.create": 4,
      "label.update": 3,
      "issue.addLabel": 7,
      "issue.removeLabel": 7,
      "comment.create 150": 7,
      "comment.update 150": 3,
      "comment.create 10000": 7,
      "comment.update 10000": 3,
    });
  });

  it("a workspace-scope op in a project-scope transaction is invalid", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const cases: Transaction[] = [
      tx(ws.projectId, labelCreate("Wrong scope")),
      tx(null, { kind: "issue.addLabel", issueId, labelId: crypto.randomUUID() }),
      tx(null, labelCreate("Mixed"), { kind: "issue.update", issueId, patch: { title: "x" } }),
    ];
    const before = await rows(ws, "SELECT COUNT(*) AS n FROM sync_log");
    for (const t of cases) {
      // At the object's boundary (parse) and, past it, in apply itself.
      expect(await submit(ws.stub, as(ws.owner), t), JSON.stringify(t.ops)).toMatchObject({ ok: false, code: "invalid" });
      await runInDurableObject(ws.stub, async (_instance, state) => {
        expect(applyTransaction(state.storage, as(ws.owner), t, Date.now())).toMatchObject({ ok: false, code: "invalid" });
      });
    }
    expect(await rows(ws, "SELECT COUNT(*) AS n FROM sync_log")).toEqual(before);
    expect(await rows(ws, "SELECT * FROM labels")).toEqual([]);
  });

  it("a transaction for an unknown project is not_found", async () => {
    const ws = await setup();
    const unknown = crypto.randomUUID();
    expect(await submit(ws.stub, as(ws.owner), tx(unknown, createIssue(unknown)))).toMatchObject({ ok: false, code: "not_found" });
    expect(await rows(ws, "SELECT * FROM applied_tx")).toEqual([]);
  });

  it("the snapshot carries labels, links, comments and activity", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws, "Snap");
    const comment = commentCreate(issueId, "Snap comment");
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.addLabel", issueId, labelId }, comment));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { priority: 1 } }));

    const page = await runInDurableObject<WorkspaceObject, Record<string, unknown[]>>(ws.stub, async (instance) => {
      const res = await instance.fetch(
        new Request(`https://object/api/w/${ws.workspaceId}/snapshot`, {
          headers: { "x-filigree-actor": JSON.stringify({ userId: ws.owner, sessionExpiresAt: Date.now() + 60_000 }) },
        }),
      );
      const body = (await res.json()) as { entities: { entity: string; rows: unknown[] }[] };
      return Object.fromEntries(body.entities.map((g) => [g.entity, g.rows]));
    });
    expect(page.label).toEqual([{ id: labelId, name: "Snap", color: "red", archivedAt: null }]);
    expect(page.issue_label).toEqual([{ issueId, labelId, projectId: ws.projectId }]);
    expect(page.comment).toEqual([expect.objectContaining({ id: comment.commentId, body: "Snap comment", authorId: ws.owner, via: null })]);
    expect(page.issue).toEqual([expect.objectContaining({ id: issueId, priority: 1 })]);
    const byField = (a: unknown, b: unknown) => String((a as { field: string }).field).localeCompare((b as { field: string }).field);
    expect([...page.activity!].sort(byField)).toEqual([
      expect.objectContaining({ issueId, projectId: ws.projectId, field: "labels", fromValue: "[]", toValue: JSON.stringify([labelId]) }),
      expect.objectContaining({ issueId, field: "priority", fromValue: "0", toValue: "1", actor: JSON.stringify(as(ws.owner)) }),
    ]);
  });
});

