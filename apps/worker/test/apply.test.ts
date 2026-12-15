import { env, runInDurableObject } from "cloudflare:test";
import type { Role, WorkflowStateCategory } from "@filigree/domain";
import {
  ISSUE_UPDATE_ALL_FIELDS_BUDGET,
  ROWS_WRITTEN_BUDGET,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { applyTransaction } from "../src/workspace/apply";
import { entityToRow } from "../src/workspace/rows";
import { TABLE_PLACEMENT } from "../src/workspace/schema";
import { okSubmit, submit } from "./helpers";

type Stub = ReturnType<typeof env.WORKSPACE.getByName>;
type Ws = {
  stub: Stub;
  workspaceId: string;
  projectId: string;
  states: Record<WorkflowStateCategory, string>;
};

const OWNER = "u-owner";
const as = (userId: string): Actor => ({ userId, via: null });
let n = 0;

async function setup(): Promise<Ws> {
  const workspaceId = `apply-test-${Date.now()}-${n++}`;
  const stub = env.WORKSPACE.getByName(workspaceId);
  await stub.init({
    workspaceId,
    owner: { userId: OWNER, name: "Owner", image: null },
    firstProject: { key: "WEB", name: "Web" },
  });
  return runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    const projectId = sql.exec<{ id: string }>("SELECT id FROM projects WHERE key = 'WEB'").one().id;
    const states = Object.fromEntries(
      sql
        .exec<{ id: string; category: string }>("SELECT id, category FROM workflow_states WHERE project_id = ?", projectId)
        .toArray()
        .map((r) => [r.category, r.id]),
    ) as Record<WorkflowStateCategory, string>;
    return { stub, workspaceId, projectId, states };
  });
}

/** Test-only member insert (no sync_log). */
async function addMember(stub: Stub, userId: string, role: Role): Promise<void> {
  await runInDurableObject(stub, async (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, NULL, 0)",
      userId,
      role,
      userId,
    );
  });
}

/** Test-only second project with an unstarted and a started state (no sync_log). */
async function addProject(stub: Stub, key: string): Promise<{ projectId: string; unstarted: string; started: string }> {
  const projectId = crypto.randomUUID();
  const unstarted = crypto.randomUUID();
  const started = crypto.randomUUID();
  await runInDurableObject(stub, async (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES (?, ?, ?, 'workspace', 0, NULL)",
      projectId,
      key,
      key,
    );
    sql.exec("INSERT INTO counters (project_id, issue_counter) VALUES (?, 0)", projectId);
    sql.exec(
      "INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, 'Todo', 'unstarted', 0), (?, ?, 'Doing', 'started', 1)",
      unstarted,
      projectId,
      started,
      projectId,
    );
  });
  return { projectId, unstarted, started };
}

const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });
const create = (projectId: string, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}): Op => ({
  kind: "issue.create",
  issueId: crypto.randomUUID(),
  projectId,
  title: "An issue",
  ...extra,
});
const update = (issueId: string, patch: Extract<Op, { kind: "issue.update" }>["patch"]): Op => ({
  kind: "issue.update",
  issueId,
  patch,
});

/**
 * Every row of the given tables (default: all placed tables but the FTS5 index, whose rows are read through from
 * `issues`), order-independent.
 */
async function dump(stub: Stub, tables = Object.keys(TABLE_PLACEMENT).filter((t) => t !== "issues_fts")): Promise<Record<string, string[]>> {
  return runInDurableObject(stub, async (_instance, state) =>
    Object.fromEntries(
      tables.map((t) => [
        t,
        state.storage.sql
          .exec(`SELECT * FROM ${t}`)
          .toArray()
          .map((r) => JSON.stringify(r))
          .sort(),
      ]),
    ),
  );
}

async function count(stub: Stub, table: string): Promise<number> {
  return runInDurableObject(
    stub,
    async (_instance, state) => state.storage.sql.exec<{ c: number }>(`SELECT count(*) AS c FROM ${table}`).one().c,
  );
}

describe("apply", () => {
  it("init is idempotent and logs its inserts", async () => {
    const { stub, workspaceId } = await setup();
    const before = await dump(stub);
    await stub.init({
      workspaceId,
      owner: { userId: OWNER, name: "Owner", image: null },
      firstProject: { key: "WEB", name: "Web" },
    });
    expect(await dump(stub)).toEqual(before);
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      const meta = Object.fromEntries(
        sql.exec<{ key: string; value: string }>("SELECT key, value FROM meta").toArray().map((r) => [r.key, r.value]),
      );
      expect(meta).toMatchObject({ workspace_id: workspaceId, role: "workspace", pruned_floor: "0" });
      const log = sql
        .exec<{ tx_id: string; actor: string; entity: string; action: string }>(
          "SELECT tx_id, actor, entity, action FROM sync_log ORDER BY sync_id",
        )
        .toArray();
      expect(log.map((r) => r.entity)).toEqual([
        "member",
        "project",
        "workflow_state",
        "workflow_state",
        "workflow_state",
        "workflow_state",
        "workflow_state",
        "workflow_state",
        "workflow_state",
      ]);
      for (const r of log) {
        expect(r).toMatchObject({ tx_id: `init:${workspaceId}`, action: "insert" });
        expect(JSON.parse(r.actor)).toEqual({ userId: OWNER, via: null });
      }
      expect(sql.exec("SELECT issue_counter FROM counters").one().issue_counter).toBe(0);
    });
  });

  it("creates issues with sequential keys", async () => {
    const { stub, projectId, states } = await setup();
    const a = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId)));
    const b = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId)));
    expect(a.created.map((c) => c.key)).toEqual(["WEB-1"]);
    expect(b.created.map((c) => c.key)).toEqual(["WEB-2"]);
    expect(b.syncId).toBeGreaterThan(a.syncId);
    expect(a.changes).toHaveLength(1);
    expect(a.changes[0]).toMatchObject({
      syncId: a.syncId,
      entity: "issue",
      entityId: a.created[0]!.issueId,
      projectId,
      action: "insert",
      data: { number: 1, stateId: states.unstarted, assigneeId: null, creatorId: OWNER, description: "" },
    });
  });

  it("parallel creates get distinct keys", async () => {
    // Passes by construction while applyTransaction stays synchronous in a single-threaded object.
    // Kept as a guard against an `await` creeping in between the counter read and write.
    const { stub, projectId } = await setup();
    const results = await Promise.all(
      Array.from({ length: 20 }, () => okSubmit(stub, as(OWNER), tx(projectId, create(projectId)))),
    );
    const keys = results.flatMap((r) => r.created.map((c) => c.key));
    expect(new Set(keys).size).toBe(20);
    expect(keys.sort()).toEqual(Array.from({ length: 20 }, (_, i) => `WEB-${i + 1}`).sort());
  });

  it("resent transaction is applied once", async () => {
    const { stub, projectId } = await setup();
    const t = tx(projectId, create(projectId));
    const first = await okSubmit(stub, as(OWNER), t);
    const logged = await count(stub, "sync_log");
    const second = await okSubmit(stub, as(OWNER), t);
    expect(first.replay).toBe(false);
    expect(second).toMatchObject({ replay: true, syncId: first.syncId, created: first.created, changes: [], rowsWritten: 0 });
    expect(await count(stub, "sync_log")).toBe(logged);
    expect(await count(stub, "issues")).toBe(1);
  });

  it("viewer is rejected", async () => {
    const { stub, projectId } = await setup();
    await addMember(stub, "u-viewer", "viewer");
    const before = await dump(stub);
    const r = await submit(stub, as("u-viewer"), tx(projectId, create(projectId)));
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect(await dump(stub)).toEqual(before);
  });

  it("a removed member's transaction is forbidden", async () => {
    const { stub, projectId } = await setup();
    await addMember(stub, "u-gone", "member");
    await okSubmit(stub, as("u-gone"), tx(projectId, create(projectId)));
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("DELETE FROM members WHERE user_id = 'u-gone'");
    });
    const before = await dump(stub);
    const r = await submit(stub, as("u-gone"), tx(projectId, create(projectId)));
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    expect(await dump(stub)).toEqual(before);
  });

  it("a member cannot write to a private project they are not in", async () => {
    const { stub, projectId } = await setup();
    await addMember(stub, "u-m", "member");
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("UPDATE projects SET visibility = 'private' WHERE id = ?", projectId);
    });
    const r = await submit(stub, as("u-m"), tx(projectId, create(projectId)));
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, 'u-m')", projectId);
    });
    await okSubmit(stub, as("u-m"), tx(projectId, create(projectId)));
  });

  it("client-chosen ids must be UUIDs", async () => {
    const { stub, projectId } = await setup();
    const before = await dump(stub);
    // About 790 KB: it would become the snapshot cursor's afterId and break paging (final review A, I1).
    const huge = "a".repeat(790_000);
    expect(await submit(stub, as(OWNER), tx(projectId, create(projectId, { issueId: huge })))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await submit(stub, as(OWNER), { ...tx(projectId, create(projectId)), id: huge })).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await dump(stub)).toEqual(before);
    // A UUIDv7, as the web client makes them, passes.
    await okSubmit(stub, as(OWNER), { ...tx(projectId, create(projectId)), id: "01890a5d-ac96-774b-bcce-b302099a8057" });
  });

  it("state from another project is invalid", async () => {
    const { stub, projectId } = await setup();
    const other = await addProject(stub, "API");
    const before = await dump(stub);
    expect(await submit(stub, as(OWNER), tx(projectId, create(projectId, { stateId: other.started })))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await submit(stub, as(OWNER), tx(projectId, create(projectId, { assigneeId: "u-nobody" })))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await dump(stub)).toEqual(before);

    const { created } = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId, { assigneeId: OWNER })));
    const issueId = created[0]!.issueId;
    const afterCreate = await dump(stub);
    expect(await submit(stub, as(OWNER), tx(projectId, update(issueId, { stateId: other.started })))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await submit(stub, as(OWNER), tx(projectId, update(issueId, { assigneeId: "u-nobody" })))).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(await dump(stub)).toEqual(afterCreate);
    await okSubmit(stub, as(OWNER), tx(projectId, update(issueId, { assigneeId: null })));
  });

  it("create with an existing issueId is a conflict", async () => {
    const { stub, projectId } = await setup();
    const op = create(projectId);
    await okSubmit(stub, as(OWNER), tx(projectId, op));
    const before = await dump(stub);
    expect(await submit(stub, as(OWNER), tx(projectId, op))).toMatchObject({ ok: false, code: "conflict" });
    expect(await dump(stub)).toEqual(before);
  });

  it("concurrent updates to different fields both survive", async () => {
    const { stub, projectId, states } = await setup();
    await addMember(stub, "u-a", "member");
    await addMember(stub, "u-b", "member");
    const { created } = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId, { title: "Original" })));
    const issueId = created[0]!.issueId;
    const ta = tx(projectId, update(issueId, { title: "From A" }));
    const tb = tx(projectId, update(issueId, { stateId: states.started }));
    await okSubmit(stub, as("u-a"), ta);
    await okSubmit(stub, as("u-b"), tb);
    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT title, state_id FROM issues WHERE id = ?", issueId).one()).toEqual({
        title: "From A",
        state_id: states.started,
      });
      const dataOf = (txId: string) =>
        Object.keys(JSON.parse(sql.exec<{ data: string }>("SELECT data FROM sync_log WHERE tx_id = ?", txId).one().data));
      expect(dataOf(ta.id).sort()).toEqual(["title", "updatedAt"]);
      expect(dataOf(tb.id).sort()).toEqual(["stateId", "updatedAt"]);
    });
  });

  it("invalid op rolls back the whole transaction", async () => {
    const { stub, projectId } = await setup();
    const before = await dump(stub);
    const r = await submit(stub, as(OWNER), tx(projectId, create(projectId), update("no-such-issue", { title: "x" })));
    expect(r).toMatchObject({ ok: false, code: "not_found" });
    expect(await dump(stub)).toEqual(before);
    expect(await count(stub, "issues")).toBe(0);
  });

  it("ops in one transaction see each other's writes", async () => {
    const { stub, projectId } = await setup();
    const c = create(projectId) as Extract<Op, { kind: "issue.create" }>;
    const r = await okSubmit(stub, as(OWNER), tx(projectId, c, update(c.issueId, { title: "Renamed" })));
    expect(r.changes.map((ch) => ch.action)).toEqual(["insert", "update"]);
    expect(r.syncId).toBe(r.changes[1]!.syncId);
  });

  it("rows written stay in budget", async () => {
    const { stub, projectId, states } = await setup();
    const c = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId)));
    expect(c.rowsWritten).toBeLessThanOrEqual(ROWS_WRITTEN_BUDGET["issue.create"]);
    const issueId = c.created[0]!.issueId;
    const patches = [{ title: "New title" }, { description: "New description" }, { stateId: states.started }, { assigneeId: OWNER }];
    for (const patch of patches) {
      const u = await okSubmit(stub, as(OWNER), tx(projectId, update(issueId, patch)));
      expect(u.rowsWritten, JSON.stringify(patch)).toBeLessThanOrEqual(ROWS_WRITTEN_BUDGET["issue.update"]);
    }
    const all = await okSubmit(
      stub,
      as(OWNER),
      tx(projectId, update(issueId, { title: "T", description: "D", stateId: states.completed, assigneeId: null })),
    );
    expect(all.rowsWritten).toBeLessThanOrEqual(ISSUE_UPDATE_ALL_FIELDS_BUDGET);
  });

  it("a transaction whose ops span two projects is invalid", async () => {
    const { stub, projectId } = await setup();
    const other = await addProject(stub, "API");
    const inOther = await okSubmit(stub, as(OWNER), tx(other.projectId, create(other.projectId)));
    const otherIssue = inOther.created[0]!.issueId;
    expect(inOther.created[0]!.key).toBe("API-1");
    const before = await dump(stub);
    const cases: Transaction[] = [
      tx(projectId, create(projectId), create(other.projectId)),
      tx(projectId, create(projectId), update(otherIssue, { title: "x" })),
      tx(projectId, create(projectId, { issueId: otherIssue })),
    ];
    for (const t of cases) {
      expect(await submit(stub, as(OWNER), t), JSON.stringify(t.ops)).toMatchObject({ ok: false, code: "invalid" });
      await runInDurableObject(stub, async (_instance, state) => {
        expect(applyTransaction(state.storage, as(OWNER), t, Date.now())).toMatchObject({ ok: false, code: "invalid" });
      });
    }
    expect(await dump(stub)).toEqual(before);
  });

  it("issue.create writes no workspace table", async () => {
    const { stub, projectId, states } = await setup();
    const workspaceTables = Object.entries(TABLE_PLACEMENT)
      .filter(([, p]) => p === "workspace")
      .map(([t]) => t);
    expect(workspaceTables.length).toBeGreaterThan(0);
    const before = await dump(stub, workspaceTables);
    const r = await okSubmit(stub, as(OWNER), tx(projectId, create(projectId, { assigneeId: OWNER })));
    await okSubmit(stub, as(OWNER), tx(projectId, update(r.created[0]!.issueId, { stateId: states.started })));
    expect(await dump(stub, workspaceTables)).toEqual(before);
  });

  it("replaying sync_log rebuilds issues, comments and label links, moves included", async () => {
    const { stub, projectId, states } = await setup();
    const other = await addProject(stub, "API");
    await addMember(stub, "u-m", "member");
    const projects = [
      { projectId, states: [states.backlog, states.unstarted, states.started, states.completed] },
      { projectId: other.projectId, states: [other.unstarted, other.started] },
    ];
    const assignees = [null, OWNER, "u-m"];
    const labelIds = ["Bug", "Feature", "Docs"].map((name) => {
      const labelId = crypto.randomUUID();
      return { labelId, op: { kind: "label.create", labelId, name, color: "red" } as Op };
    });
    await okSubmit(stub, as(OWNER), tx(null, ...labelIds.map((l) => l.op)));
    const labels = labelIds.map((l) => l.labelId);
    // Deterministic PRNG (mulberry32) so a failure reproduces.
    let seed = 0x5eed;
    const rand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
    const issuesBy = new Map<string, string[]>([
      [projectId, []],
      [other.projectId, []],
    ]);
    /** Comments by project, with their author. */
    const commentsBy = new Map<string, { id: string; author: string }[]>([
      [projectId, []],
      [other.projectId, []],
    ]);
    let rejected = 0;
    let moves = 0;
    for (let i = 0; i < 120; i++) {
      const p = pick(projects);
      // Task 3.10: now and then a move to the other project, alone in a workspace transaction (decision 0004).
      if (rand() < 0.1 && issuesBy.get(p.projectId)!.length > 0) {
        const to = projects.find((q) => q.projectId !== p.projectId)!;
        const issueId = pick(issuesBy.get(p.projectId)!);
        const r = await submit(stub, as(pick([OWNER, "u-m"])), tx(null, { kind: "issue.move", issueId, toProjectId: to.projectId, stateId: pick(to.states) }));
        if (r.ok) {
          issuesBy.set(p.projectId, issuesBy.get(p.projectId)!.filter((id) => id !== issueId));
          issuesBy.get(to.projectId)!.push(issueId);
          moves++;
        } else rejected++;
        continue;
      }
      const actor = pick([OWNER, "u-m"]);
      const ops: Op[] = [];
      const fresh: string[] = [];
      const freshComments: { id: string; author: string }[] = [];
      for (let k = 1 + Math.floor(rand() * 3); k > 0; k--) {
        const known = [...issuesBy.get(p.projectId)!, ...fresh];
        const roll = rand();
        if (roll < 0.3 || known.length === 0) {
          const op = create(p.projectId, {
            title: `issue ${i}.${k}`,
            ...(rand() < 0.5 ? { stateId: pick(p.states) } : {}),
            ...(rand() < 0.5 ? { assigneeId: pick(assignees) } : {}),
            ...(rand() < 0.5 ? { description: `desc ${i}` } : {}),
            ...(rand() < 0.3 ? { priority: pick([1, 2, 3, 4] as const) } : {}),
          }) as Extract<Op, { kind: "issue.create" }>;
          fresh.push(op.issueId);
          ops.push(op);
        } else if (roll < 0.55) {
          const patch: Extract<Op, { kind: "issue.update" }>["patch"] = {};
          if (rand() < 0.5) patch.title = `title ${i}.${k}`;
          if (rand() < 0.3) patch.description = `description ${i}.${k}`;
          if (rand() < 0.5) patch.stateId = pick(p.states);
          if (rand() < 0.3) patch.priority = pick([0, 1, 2, 3, 4] as const);
          if (rand() < 0.4 || Object.keys(patch).length === 0) patch.assigneeId = pick(assignees);
          ops.push(update(pick(known), patch));
        } else if (roll < 0.7) {
          ops.push({ kind: "issue.addLabel", issueId: pick(known), labelId: pick(labels) });
        } else if (roll < 0.78) {
          ops.push({ kind: "issue.removeLabel", issueId: pick(known), labelId: pick(labels) });
        } else if (roll < 0.88) {
          const commentId = crypto.randomUUID();
          freshComments.push({ id: commentId, author: actor });
          ops.push({ kind: "comment.create", commentId, issueId: pick(known), body: `comment ${i}.${k}` });
        } else if (roll < 0.96) {
          const mine = [...commentsBy.get(p.projectId)!, ...freshComments].filter((c) => c.author === actor || rand() < 0.1);
          if (mine.length === 0) continue;
          ops.push({ kind: "comment.update", commentId: pick(mine).id, body: `edited ${i}.${k}` });
        } else {
          ops.push(update("no-such-issue", { title: "x" }));
        }
      }
      if (ops.length === 0) continue;
      const r = await submit(stub, as(actor), tx(p.projectId, ...ops));
      if (r.ok) {
        issuesBy.get(p.projectId)!.push(...fresh);
        commentsBy.get(p.projectId)!.push(...freshComments);
      } else rejected++;
    }
    expect(rejected).toBeGreaterThan(0);
    expect(moves).toBeGreaterThan(3);

    await runInDurableObject(stub, async (_instance, state) => {
      const sql = state.storage.sql;
      /** Rule 10 over the log of `entity`: insert upserts; update and delete apply only when the projectId matches the stored row's. */
      const replay = (entity: "issue" | "comment" | "issue_label") => {
        const log = sql
          .exec<{ entity_id: string; project_id: string; action: string; data: string }>(
            "SELECT entity_id, project_id, action, data FROM sync_log WHERE entity = ? ORDER BY sync_id",
            entity,
          )
          .toArray();
        const rebuilt = new Map<string, Record<string, SqlStorageValue>>();
        for (const ch of log) {
          const cols = entityToRow(entity, JSON.parse(ch.data));
          const stored = rebuilt.get(ch.entity_id);
          if (ch.action === "insert") rebuilt.set(ch.entity_id, cols);
          else if (stored && stored.project_id === ch.project_id) {
            if (ch.action === "update") rebuilt.set(ch.entity_id, { ...stored, ...cols });
            else rebuilt.delete(ch.entity_id);
          }
        }
        return [...rebuilt.values()].map((r) => JSON.stringify(Object.entries(r).sort())).sort();
      };
      const tableOf = (query: string) =>
        sql
          .exec(query)
          .toArray()
          .map((r) => JSON.stringify(Object.entries(r).sort()))
          .sort();
      const issues = tableOf("SELECT * FROM issues");
      const comments = tableOf("SELECT * FROM comments");
      const links = tableOf("SELECT * FROM issue_labels");
      expect(issues.length).toBeGreaterThan(20);
      expect(comments.length).toBeGreaterThan(5);
      expect(links.length).toBeGreaterThan(3);
      expect(replay("issue")).toEqual(issues);
      expect(replay("comment")).toEqual(comments);
      expect(replay("issue_label")).toEqual(links);
      // Some links were removed again, so the log holds deletes the replay had to honour.
      expect(sql.exec("SELECT COUNT(*) AS n FROM sync_log WHERE entity = 'issue_label' AND action = 'delete'").one().n).toBeGreaterThan(0);
    });
  });
});
