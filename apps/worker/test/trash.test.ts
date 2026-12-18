// Task 3.8: soft delete, trash and restore, and archive, in the write path, the snapshot and the sync log.
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import type { WorkflowStateCategory } from "@filigree/domain";
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  snapshotPage,
  type Actor,
  type Op,
  type SnapshotPage,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { applyTransaction, type MirrorRow } from "../src/workspace/apply";
import { workspaceStub } from "../src/workspace/cross-project";
import { migrate } from "../src/workspace/migrate";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { ORIGIN, addMember, createWorkspace, okSubmit, openSocket, signIn, submit, type Stub } from "./helpers";

const as = (userId: string, via: string | null = null): Actor => ({ userId, via });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { stub: Stub; workspaceId: string; projectId: string; owner: string; ownerCookie: string; states: Record<WorkflowStateCategory, string> };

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
  const { cookie } = await signIn(owner);
  return { stub, workspaceId, projectId, owner, ownerCookie: cookie, states };
}

async function newIssue(ws: Ws, title = "An issue"): Promise<string> {
  const issueId = crypto.randomUUID();
  await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.create", issueId, projectId: ws.projectId, title }));
  return issueId;
}

async function newLabel(ws: Ws): Promise<string> {
  const labelId = crypto.randomUUID();
  await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "label.create", labelId, name: uid("label"), color: "red" }));
  return labelId;
}

type IssueRow = { number: number; deleted_at: number | null; deleted_by: string | null; archived_at: number | null; updated_at: number };
const issueRow = (ws: Ws, issueId: string) =>
  runInDurableObject(ws.stub, async (_instance, state) =>
    state.storage.sql
      .exec<IssueRow>("SELECT number, deleted_at, deleted_by, archived_at, updated_at FROM issues WHERE id = ?", issueId)
      .one(),
  );

const del = (issueId: string): Op => ({ kind: "issue.delete", issueId });
const restore = (issueId: string): Op => ({ kind: "issue.restore", issueId });

/** Every page of the snapshot, through the Worker. */
async function walkSnapshot(workspaceId: string, cookie: string): Promise<SnapshotPage[]> {
  const pages: SnapshotPage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 50; i++) {
    const url = new URL(`${ORIGIN}/api/w/${workspaceId}/snapshot`);
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    const res = await exports.default.fetch(new Request(url, { headers: { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } }));
    expect(res.status).toBe(200);
    const page = snapshotPage.parse(await res.json()) as SnapshotPage;
    pages.push(page);
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("snapshot did not end");
}
const rowsOf = (pages: SnapshotPage[], entity: string) =>
  pages.flatMap((p) => p.entities.filter((g) => g.entity === entity).flatMap((g) => g.rows));

describe("soft delete", () => {
  it("issue.delete writes 6 rows", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const r = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(issueId)));
    // issue row 1, its `updated_at` index entry 1, its `issues_deleted` entry 1, activity 1, sync_log 1, applied_tx 1.
    expect(r.rowsWritten).toBe(6);
    expect(r.rowsWritten).toBe(ROWS_WRITTEN_BUDGET["issue.delete"]);
  });

  it("is an ordinary update of the issue under its project, with one activity row", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const r = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(issueId)));
    const row = await issueRow(ws, issueId);
    expect(row.deleted_at).toEqual(expect.any(Number));
    expect(row.deleted_by).toBe(ws.owner);
    expect(row.updated_at).toBe(row.deleted_at);
    expect(r.changes).toEqual([
      expect.objectContaining({
        entity: "issue",
        entityId: issueId,
        projectId: ws.projectId,
        action: "update",
        data: { deletedAt: row.deleted_at, deletedBy: ws.owner, updatedAt: row.deleted_at },
      }),
    ]);
    const activity = await runInDurableObject(ws.stub, async (_instance, state) =>
      state.storage.sql.exec<{ field: string; from_value: string; to_value: string }>("SELECT field, from_value, to_value FROM activity WHERE issue_id = ?", issueId).toArray(),
    );
    expect(activity).toEqual([{ field: "deletedAt", from_value: "null", to_value: JSON.stringify(row.deleted_at) }]);
    // Nobody is notified of a delete.
    expect(r.notify).toEqual([]);
  });

  it("a transaction with two issue.delete ops is invalid", async () => {
    const ws = await setup();
    const a = await newIssue(ws, "A");
    const b = await newIssue(ws, "B");
    const r = await submit(ws.stub, as(ws.owner), tx(ws.projectId, del(a), del(b)));
    expect(r).toMatchObject({ ok: false, code: "invalid" });
    // Even the same issue twice; and nothing was written.
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, del(a), del(a)))).toMatchObject({ ok: false, code: "invalid" });
    expect((await issueRow(ws, a)).deleted_at).toBeNull();
    expect((await issueRow(ws, b)).deleted_at).toBeNull();
    // One delete beside other ops is fine.
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(a), { kind: "issue.update", issueId: b, patch: { title: "B2" } }));
  });

  it("apply refuses every op on a deleted issue except issue.restore", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const commentId = crypto.randomUUID();
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "comment.create", commentId, issueId, body: "Hi" }, { kind: "issue.addLabel", issueId, labelId }));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(issueId)));
    const refused: Op[] = [
      del(issueId),
      { kind: "issue.update", issueId, patch: { title: "No" } },
      { kind: "issue.update", issueId, patch: { sortOrder: 3 } },
      { kind: "issue.addLabel", issueId, labelId: await newLabel(ws) },
      { kind: "issue.removeLabel", issueId, labelId },
      { kind: "comment.create", commentId: crypto.randomUUID(), issueId, body: "No" },
      { kind: "comment.update", commentId, body: "No" },
      { kind: "issue.archive", issueId, archived: true },
    ];
    for (const op of refused) {
      expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, op)), op.kind).toMatchObject({ ok: false, code: "invalid" });
    }
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, restore(issueId)));
  });

  it("restore brings it back with its key", async () => {
    const ws = await setup();
    await newIssue(ws, "First");
    const issueId = await newIssue(ws, "Second");
    const { number } = await issueRow(ws, issueId);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(issueId)));
    const deleted = await issueRow(ws, issueId);
    const r = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, restore(issueId)));
    const row = await issueRow(ws, issueId);
    expect(row).toMatchObject({ number, deleted_at: null, deleted_by: null });
    expect(number).toBe(2);
    expect(r.changes).toEqual([
      expect.objectContaining({ entity: "issue", entityId: issueId, action: "update", data: { deletedAt: null, deletedBy: null, updatedAt: row.updated_at } }),
    ]);
    // A new issue never takes the restored issue's number.
    await newIssue(ws, "Third");
    const numbers = await runInDurableObject(ws.stub, async (_instance, state) =>
      state.storage.sql.exec<{ number: number }>("SELECT number FROM issues WHERE project_id = ? ORDER BY number", ws.projectId).toArray().map((x) => x.number),
    );
    expect(numbers).toEqual([1, 2, 3]);
    const lines = await runInDurableObject(ws.stub, async (_instance, state) =>
      state.storage.sql.exec<{ from_value: string; to_value: string }>("SELECT from_value, to_value FROM activity WHERE issue_id = ? ORDER BY created_at", issueId).toArray(),
    );
    expect(lines.at(-1)).toEqual({ from_value: JSON.stringify(deleted.deleted_at), to_value: "null" });
    // Restoring a live issue is a no-op.
    const again = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, restore(issueId)));
    expect(again).toMatchObject({ changes: [], rowsWritten: 1 });
  });

  it("a member deletes and restores; a viewer does neither", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const member = uid("member");
    const viewer = uid("viewer");
    await addMember(ws.workspaceId, member, "member");
    await addMember(ws.workspaceId, viewer, "viewer");
    expect(await submit(ws.stub, as(viewer), tx(ws.projectId, del(issueId)))).toMatchObject({ ok: false, code: "forbidden" });
    await okSubmit(ws.stub, as(member), tx(ws.projectId, del(issueId)));
    expect(await submit(ws.stub, as(viewer), tx(ws.projectId, restore(issueId)))).toMatchObject({ ok: false, code: "forbidden" });
    await okSubmit(ws.stub, as(member), tx(ws.projectId, restore(issueId)));
  });

  it("the snapshot includes a deleted issue with its children, and the delete fans out as an update", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const commentId = crypto.randomUUID();
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "comment.create", commentId, issueId, body: "Hi" }, { kind: "issue.addLabel", issueId, labelId }));

    const socket = await openSocket(ws.workspaceId, ws.ownerCookie);
    socket.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.workspaceId, lastSyncId: 0 });
    await socket.next((m) => m.t === "caught-up");
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, del(issueId)));
    const pushed = await socket.next((m) => m.t === "changes");
    expect(pushed).toMatchObject({ t: "changes", changes: [{ entity: "issue", entityId: issueId, action: "update", data: { deletedBy: ws.owner } }] });
    socket.close();

    const pages = await walkSnapshot(ws.workspaceId, ws.ownerCookie);
    const issue = rowsOf(pages, "issue").find((r) => r.id === issueId);
    expect(issue).toMatchObject({ id: issueId, deletedAt: expect.any(Number), deletedBy: ws.owner, archivedAt: null });
    expect(rowsOf(pages, "comment").map((r) => r.id)).toContain(commentId);
    expect(rowsOf(pages, "issue_label").map((r) => r.issueId)).toContain(issueId);
    // Task 4.1: activity is omitted from snapshots and loaded on demand via `/history`.
    expect(rowsOf(pages, "activity")).toEqual([]);
  });
});

describe("archive", () => {
  it("issue.archive sets and clears archivedAt; again is a no-op", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const on = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId, archived: true }));
    const row = await issueRow(ws, issueId);
    expect(row.archived_at).toEqual(expect.any(Number));
    expect(on.changes).toEqual([expect.objectContaining({ entity: "issue", action: "update", data: { archivedAt: row.archived_at, updatedAt: row.archived_at } })]);
    expect(await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId, archived: true }))).toMatchObject({ changes: [] });
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId, archived: false }));
    expect((await issueRow(ws, issueId)).archived_at).toBeNull();
    // An archived issue still takes edits (it opens by key).
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId, archived: true }));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { title: "Still editable" } }));
  });

  it("project.archive and label.archive are workspace ops that report the mirrored rows they wrote", async () => {
    const ws = await setup();
    const labelId = await newLabel(ws);
    const mirrored: MirrorRow[][] = [];
    const run = (op: Op) =>
      runInDurableObject(ws.stub, async (_instance, state) => applyTransaction(state.storage, as(ws.owner), tx(null, op), Date.now(), (rows) => mirrored.push(rows)));
    const p = await run({ kind: "project.archive", projectId: ws.projectId, archived: true });
    expect(p).toMatchObject({ ok: true, changes: [{ entity: "project", entityId: ws.projectId, projectId: ws.projectId, action: "update", data: { archivedAt: expect.any(Number) } }] });
    const l = await run({ kind: "label.archive", labelId, archived: true });
    expect(l).toMatchObject({ ok: true, changes: [{ entity: "label", entityId: labelId, projectId: null, action: "update", data: { archivedAt: expect.any(Number) } }] });
    expect(mirrored).toEqual([[{ table: "projects", projectId: ws.projectId }], [{ table: "labels", labelId }]]);
    // Again: no-ops, with nothing mirrored.
    expect(await run({ kind: "project.archive", projectId: ws.projectId, archived: true })).toMatchObject({ ok: true, changes: [] });
    expect(mirrored).toHaveLength(2);
    // Unarchive clears it.
    expect(await run({ kind: "label.archive", labelId, archived: false })).toMatchObject({ ok: true, changes: [{ data: { archivedAt: null } }] });
    // A member may not archive a project or a label.
    const member = uid("member");
    await addMember(ws.workspaceId, member, "member");
    expect(await submit(ws.stub, as(member), tx(null, { kind: "label.archive", labelId, archived: true }))).toMatchObject({ ok: false, code: "forbidden" });
    expect(await submit(ws.stub, as(member), tx(null, { kind: "project.archive", projectId: ws.projectId, archived: false }))).toMatchObject({ ok: false, code: "forbidden" });
  });
});

describe("rows written (decision 0003 derive rule: measured)", () => {
  it("each new op kind writes exactly its measured budget", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const labelId = await newLabel(ws);
    const check = async (kind: Op["kind"], t: Transaction) => {
      const r = await okSubmit(ws.stub, as(ws.owner), t);
      expect(r.changes.length, kind).toBeGreaterThan(0);
      expect(r.rowsWritten, kind).toBe(ROWS_WRITTEN_BUDGET[kind]);
    };
    await check("issue.delete", tx(ws.projectId, del(issueId)));
    await check("issue.restore", tx(ws.projectId, restore(issueId)));
    await check("issue.archive", tx(ws.projectId, { kind: "issue.archive", issueId, archived: true }));
    // Unarchiving leaves the partial index `issues_archived` (not counted, as with `issue.restore`): 5 rows.
    const unarchive = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.archive", issueId, archived: false }));
    expect(unarchive.rowsWritten).toBe(ROWS_WRITTEN_BUDGET["issue.archive"] - 1);
    await check("project.archive", tx(null, { kind: "project.archive", projectId: ws.projectId, archived: true }));
    await check("label.archive", tx(null, { kind: "label.archive", labelId, archived: true }));
  });

  it("migration v8 adds the columns and the partial index and writes no row per issue", async () => {
    /** An object at version 7 holding `issues` issues; runs v8 and returns the rows each statement wrote. */
    const run = (issues: number) =>
      runInDurableObject(env.WORKSPACE.getByName(uid("migrate-trash")), async (_instance, state) => {
        const sql = state.storage.sql;
        sql.exec("DROP INDEX IF EXISTS issues_archived");
        sql.exec("DROP INDEX issues_deleted");
        for (const c of ["deleted_at", "deleted_by", "archived_at"]) sql.exec(`ALTER TABLE issues DROP COLUMN ${c}`);
        sql.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
        for (let i = 1; i <= issues; i++) sql.exec("INSERT INTO issues (id, project_id, number, title, updated_at) VALUES (?, 'p1', ?, 't', 42)", `i${i}`, i);
        // The migration's own statements, each cursor's rowsWritten.
        const perStatement: number[] = [];
        const counting = {
          exec: (query: string, ...bindings: unknown[]) => {
            const cursor = sql.exec(query, ...bindings);
            cursor.toArray();
            perStatement.push(cursor.rowsWritten);
            return cursor;
          },
        } as unknown as SqlStorage;
        WORKSPACE_MIGRATIONS.find((m) => m.version === 8)!.up(counting);
        sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
        expect(migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 8))).toEqual({ from: 8, to: 8 });
        expect(sql.exec("SELECT count(*) AS n FROM issues WHERE deleted_at IS NULL AND deleted_by IS NULL AND archived_at IS NULL").one().n).toBe(issues);
        const index = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'issues_deleted'").one().sql;
        expect(index).toMatch(/WHERE deleted_at IS NOT NULL/);
        // The purge's scan (Task 4.2) is a range read of the partial index.
        const plan = sql
          .exec<{ detail: string }>("EXPLAIN QUERY PLAN SELECT id FROM issues WHERE deleted_at IS NOT NULL AND deleted_at < ?", 1)
          .toArray()
          .map((r) => r.detail)
          .join(" ");
        expect(plan).toMatch(/issues_deleted/);
        return perStatement;
      });
    // Each statement writes its one schema row (`sqlite_master`) and nothing per issue: no backfill, and the
    // partial index holds no entry while every `deleted_at` is NULL.
    const empty = await run(0);
    expect(empty).toEqual([1, 1, 1, 1]);
    expect(await run(200)).toEqual(empty);
  });
});
