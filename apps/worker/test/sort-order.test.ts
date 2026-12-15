// Task 2.5: `issues.sort_order`, the board's manual order. A `sortOrder` patch is a placement, not an
// edit: it writes no `activity` row and leaves `updated_at` alone, so a drag never reorders "updated"
// lists or fills the activity feed.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { compareManual, MANUAL_ORDER_SQL, NULL_ORDER_BASE, type WorkflowStateCategory } from "@filigree/domain";
import {
  ISSUE_UPDATE_ALL_FIELDS_BUDGET,
  ISSUE_UPDATE_SORT_ORDER_BUDGET,
  TX_MAX_CREATES,
  TX_MAX_OPS,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  snapshotPage,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { migrate } from "../src/workspace/migrate";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { ORIGIN, createWorkspace, okSubmit, signIn, submit, type Stub } from "./helpers";

const as = (userId: string): Actor => ({ userId, via: null });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { stub: Stub; workspaceId: string; projectId: string; owner: string; states: Record<WorkflowStateCategory, string> };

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

async function newIssue(ws: Ws): Promise<string> {
  const issueId = crypto.randomUUID();
  await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.create", issueId, projectId: ws.projectId, title: "Card" }));
  return issueId;
}

type IssueCols = { sort_order: number | null; updated_at: number };
const issueRow = (ws: Ws, issueId: string) =>
  runInDurableObject(ws.stub, async (_instance, state) =>
    state.storage.sql.exec<IssueCols>("SELECT sort_order, updated_at FROM issues WHERE id = ?", issueId).one(),
  );
const activityFields = (ws: Ws, issueId: string) =>
  runInDurableObject(ws.stub, async (_instance, state) =>
    state.storage.sql
      .exec<{ field: string }>("SELECT field FROM activity WHERE issue_id = ? ORDER BY field", issueId)
      .toArray()
      .map((r) => r.field),
  );

describe("sort_order", () => {
  it("a new issue has no sort order: NULL sorts after numbered rows, by number", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    expect((await issueRow(ws, issueId)).sort_order).toBeNull();
  });

  it("a sortOrder-only update writes 3 rows, no activity and keeps updated_at", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const before = await issueRow(ws, issueId);
    await new Promise((r) => setTimeout(r, 5)); // a later `now` would show if updated_at moved

    const r = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { sortOrder: 1.5 } }));
    expect(ISSUE_UPDATE_SORT_ORDER_BUDGET).toBe(3);
    expect(r.rowsWritten).toBe(ISSUE_UPDATE_SORT_ORDER_BUDGET);
    // The change carries only the field: clients keep their updatedAt too.
    expect(r.changes.map((c) => [c.entity, c.action, c.data])).toEqual([["issue", "update", { sortOrder: 1.5 }]]);
    expect(await issueRow(ws, issueId)).toEqual({ sort_order: 1.5, updated_at: before.updated_at });
    expect(await activityFields(ws, issueId)).toEqual([]);
    // No notification either: a placement is not news.
    expect(r.notify).toEqual([]);
  });

  it("a mixed patch with sortOrder writes no sortOrder activity", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const before = await issueRow(ws, issueId);
    await new Promise((r) => setTimeout(r, 5));

    const r = await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(ws.projectId, { kind: "issue.update", issueId, patch: { stateId: ws.states.started, sortOrder: -2.25 } }),
    );
    const after = await issueRow(ws, issueId);
    expect(after.sort_order).toBe(-2.25);
    expect(after.updated_at).toBeGreaterThan(before.updated_at); // the state change is an edit
    expect(await activityFields(ws, issueId)).toEqual(["stateId"]);
    expect(r.changes[0]!.data).toEqual({ stateId: ws.states.started, sortOrder: -2.25, updatedAt: after.updated_at });
    // The heaviest one-field update (7) and nothing for the placement beyond the row it already writes.
    expect(r.rowsWritten).toBe(7);

    // Every field plus sortOrder stays within the all-fields budget: sortOrder adds no activity row.
    const all = await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(ws.projectId, {
        kind: "issue.update",
        issueId,
        patch: { title: "T", description: "D", stateId: ws.states.completed, assigneeId: ws.owner, priority: 2, sortOrder: 4 },
      }),
    );
    expect(all.rowsWritten).toBeLessThanOrEqual(ISSUE_UPDATE_ALL_FIELDS_BUDGET);
  });

  it("a sortOrder that is not a finite number is refused", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    const bad = { kind: "issue.update", issueId, patch: { sortOrder: "1" } } as unknown as Op;
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, bad))).toMatchObject({ ok: false, code: "invalid" });
  });

  it("the snapshot carries sortOrder", async () => {
    const ws = await setup();
    const issueId = await newIssue(ws);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { sortOrder: 7 } }));
    const { cookie } = await signIn(ws.owner);
    const rows: { id?: string; sortOrder?: unknown }[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 50; i++) {
      const url = new URL(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`);
      if (cursor !== null) url.searchParams.set("cursor", cursor);
      const res = await exports.default.fetch(new Request(url, { headers: { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } }));
      expect(res.status).toBe(200);
      const page = snapshotPage.parse(await res.json());
      for (const g of page.entities) if (g.entity === "issue") rows.push(...(g.rows as typeof rows));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    const issue = rows.find((row) => row.id === issueId);
    expect(issue?.sortOrder).toBe(7);
  });

  it("MANUAL_ORDER_SQL orders issues as the client's compareManual does", async () => {
    const ws = await setup();
    const keys: (number | null)[] = [null, 5, -1, null, NULL_ORDER_BASE + 2.5, 0.5, null];
    const rows = await runInDurableObject(ws.stub, async (_instance, state) => {
      const sql = state.storage.sql;
      keys.forEach((sortOrder, i) =>
        sql.exec(
          "INSERT INTO issues (id, project_id, number, title, sort_order) VALUES (?, ?, ?, 't', ?)",
          `i${i}`,
          ws.projectId,
          i + 1,
          sortOrder,
        ),
      );
      return sql
        .exec<{ id: string; number: number; sort_order: number | null }>(
          `SELECT id, number, sort_order FROM issues WHERE project_id = ? ORDER BY ${MANUAL_ORDER_SQL}`,
          ws.projectId,
        )
        .toArray();
    });
    const client = rows.map((r) => ({ id: r.id, number: r.number, sortOrder: r.sort_order })).sort(compareManual);
    expect(rows.map((r) => r.id)).toEqual(client.map((r) => r.id));
    // Placed ones first; the explicit key in the band sits between issues 2 and 3's implicit keys.
    expect(rows.map((r) => r.id)).toEqual(["i2", "i5", "i1", "i0", "i4", "i3", "i6"]);
  });

  it("migration v6 only adds the column: existing issues keep NULL, no row is rewritten", async () => {
    await runInDurableObject(env.WORKSPACE.getByName(uid("migrate-sort")), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE issues DROP COLUMN sort_order");
      sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
      sql.exec("INSERT INTO issues (id, project_id, number, title, updated_at) VALUES ('i1', 'p1', 1, 't', 42)");
      expect(migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 6))).toEqual({ from: 5, to: 6 });
      expect(sql.exec("SELECT id, sort_order, updated_at FROM issues").toArray()).toEqual([{ id: "i1", sort_order: null, updated_at: 42 }]);
      expect(sql.exec<{ type: string }>("SELECT type FROM pragma_table_info('issues') WHERE name = 'sort_order'").one().type).toBe("REAL");
      // Not indexed: a placement costs the row only.
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND sql LIKE '%sort_order%'").toArray()).toEqual([]);
    });
  });
});

describe("transaction size (TX_MAX_OPS)", () => {
  /** `n` new issues, created `TX_MAX_CREATES` at a time. */
  async function newIssues(ws: Ws, n: number): Promise<string[]> {
    const ids = Array.from({ length: n }, () => crypto.randomUUID());
    for (let i = 0; i < n; i += TX_MAX_CREATES) {
      const ops = ids.slice(i, i + TX_MAX_CREATES).map((issueId): Op => ({ kind: "issue.create", issueId, projectId: ws.projectId, title: "Card" }));
      await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops));
    }
    return ids;
  }
  const titles = (ws: Ws, ids: string[]) =>
    runInDurableObject(ws.stub, async (_instance, state) =>
      ids.map((id) => state.storage.sql.exec<{ title: string }>("SELECT title FROM issues WHERE id = ?", id).one().title),
    );

  it("a transaction of more than 20 ops is refused as invalid and changes nothing; 20 pass", async () => {
    const ws = await setup();
    const ids = await newIssues(ws, TX_MAX_OPS + 1);
    const retitle = (list: string[]) => list.map((issueId): Op => ({ kind: "issue.update", issueId, patch: { title: "Bulk" } }));
    const refused = await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...retitle(ids)));
    expect(refused).toEqual({
      ok: false,
      code: "invalid",
      message: "transaction has 21 ops; at most 20 are allowed (sortOrder-only moves aside): send them in smaller transactions",
    });
    expect(new Set(await titles(ws, ids))).toEqual(new Set(["Card"]));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...retitle(ids.slice(0, TX_MAX_OPS))));
    expect(await titles(ws, ids.slice(0, TX_MAX_OPS))).toEqual(Array.from({ length: TX_MAX_OPS }, () => "Bulk"));
  });

  it("sortOrder-only updates do not count: the board's 50-card rebalance passes, with one state change in it", async () => {
    const ws = await setup();
    const ids = await newIssues(ws, 50);
    const ops = ids.map((issueId, i): Op => ({ kind: "issue.update", issueId, patch: i === 0 ? { stateId: ws.states.started, sortOrder: 0 } : { sortOrder: i } }));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops));
    // 21 counted ops among sortOrder-only ones are still refused.
    const mixed = ids.map((issueId, i): Op => ({ kind: "issue.update", issueId, patch: i <= TX_MAX_OPS ? { title: "Mixed" } : { sortOrder: 100 + i } }));
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...mixed))).toMatchObject({ ok: false, code: "invalid" });
  });
});
