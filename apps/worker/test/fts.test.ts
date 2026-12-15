// Task 3.4: the SQL + FTS5 compiler against the object's real SQLite, the v9 index and its triggers, the
// backfill that fills the index after the migration, and the alarm multiplexer that runs it.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { compileFacetSql, compileToSql, memberNameIndex, parseQuery, resolveQuery, type ResolveContext, type SearchSqlOptions } from "@filigree/query";
import { PROTOCOL_VERSION, TX_MAX_CREATES, workspaceObjectName, type Actor, type Op, type Transaction } from "@filigree/sync";
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  assertFtsReady,
  FTS_BACKFILL_BATCH_ROWS,
  FTS_BACKFILL_ROWS_PER_DAY,
  ftsBackfillBatch,
  ftsBackfillStep,
  IndexBuildingError,
  readFtsBackfill,
  type FtsBackfill,
} from "../src/workspace/fts-backfill";
import { workspaceStub } from "../src/workspace/cross-project";
import { migrate } from "../src/workspace/migrate";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { addMember, createWorkspace, okSubmit, openSocket, signIn, undoV9, type Stub } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { owner: string; workspaceId: string; projectId: string; stub: Stub; states: Record<string, string> };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const stub = workspaceStub(env, workspaceId);
  const states = await runInDurableObject(stub, (_i, state) =>
    Object.fromEntries(
      state.storage.sql
        .exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states WHERE project_id = ?", projectId)
        .toArray()
        .map((s) => [s.name.toLowerCase(), s.id]),
    ),
  );
  return { owner, workspaceId, projectId, stub, states };
}

/** Creates issues through apply (so the triggers run); returns their ids in order. */
async function createIssues(ws: Ws, issues: { title: string; description?: string }[]): Promise<string[]> {
  const ids: string[] = [];
  for (let i = 0; i < issues.length; i += TX_MAX_CREATES) {
    const ops = issues.slice(i, i + TX_MAX_CREATES).map((it): Op => {
      const issueId = crypto.randomUUID();
      ids.push(issueId);
      return { kind: "issue.create", issueId, projectId: ws.projectId, title: it.title, ...(it.description === undefined ? {} : { description: it.description }) };
    });
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops));
  }
  return ids;
}

/** The context the query resolves against, read from the object's own rows. */
async function contextOf(ws: Ws): Promise<ResolveContext> {
  return runInDurableObject(ws.stub, (_i, state) => {
    const sql = state.storage.sql;
    const statesByName = new Map<string, string[]>();
    for (const s of sql.exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states").toArray()) {
      const key = s.name.toLowerCase();
      statesByName.set(key, [...(statesByName.get(key) ?? []), s.id]);
    }
    return {
      me: ws.owner,
      now: Date.now(),
      projectsByKey: new Map(sql.exec<{ id: string; key: string }>("SELECT id, key FROM projects").toArray().map((p) => [p.key, p.id])),
      membersByName: memberNameIndex(sql.exec<{ user_id: string; name: string }>("SELECT user_id, name FROM members").toArray().map((m) => ({ id: m.user_id, name: m.name }))),
      statesByName,
      labelsByName: new Map(sql.exec<{ id: string; name: string }>("SELECT id, name FROM labels").toArray().map((l) => [l.name.toLowerCase(), l.id])),
    };
  });
}

/** Runs the compiled query in the object; returns the matching issues' ids in result order. */
async function search(ws: Ws, query: string, opts: Partial<SearchSqlOptions> = {}): Promise<string[]> {
  const parsed = parseQuery(query);
  if (!parsed.ok) throw new Error(`${query}: ${parsed.error.message}`);
  const q = resolveQuery(parsed.ast, await contextOf(ws));
  const { sql, params } = compileToSql(q, { projectIds: [ws.projectId], includeArchived: false, limit: 50, ...opts });
  return runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ id: string }>(sql, ...params).toArray().map((r) => r.id));
}

/** FTS5's own check of the index against its content table (`issues`): throws when they differ. */
function integrityCheck(sql: SqlStorage): void {
  sql.exec("INSERT INTO issues_fts (issues_fts, rank) VALUES ('integrity-check', 1)");
}

/** Back to version 8 and migrated again: the object a deploy finds, with every issue not yet indexed. */
async function remigrate(stub: Stub): Promise<FtsBackfill> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    undoV9(sql);
    sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
    expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 8, to: WORKSPACE_MIGRATIONS.at(-1)!.version });
    return readFtsBackfill(sql)!;
  });
}

const backfillOf = (stub: Stub) => runInDurableObject(stub, (_i, state) => readFtsBackfill(state.storage.sql)!);

describe("SQL + FTS5 compiler on the real tables", () => {
  it("the spec's example runs and finds its issue", async () => {
    const ws = await setup();
    const [hit, other] = await createIssues(ws, [
      { title: "Login bug on Safari", description: "The login form loses focus" },
      { title: "Login page copy" },
    ]);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId: hit!, patch: { assigneeId: ws.owner, stateId: ws.states["in progress"]! } }));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId: other!, patch: { assigneeId: ws.owner } }));
    expect(await search(ws, 'project: WEB assignee: me state: Todo, "In Progress" label: -wontfix updated: >now-7d login bug')).toEqual([hit]);
  });

  it("FTS5 operators in free text are matched literally", async () => {
    const ws = await setup();
    const ids = await createIssues(ws, [
      { title: "Fix NEAR(cache) crash" },
      { title: "Use ^anchor and col:value", description: 'Quote "hello" world' },
      { title: "AND OR NOT keywords", description: "a*b c-d" },
      { title: "Plain cache issue" },
    ]);
    const [near, caret, words, plain] = ids;
    const cases: [string, (string | undefined)[]][] = [
      ["NEAR", [near]],
      ["NEAR(cache)", [near]],
      ['"NEAR(cache)"', [near]],
      ["NEAR(cache crash)", [near]],
      ["^anchor", [caret]],
      ["col:value", [caret]],
      ["title:anchor", []], // a column filter in FTS5; here a phrase of two words
      ['"\\"hello\\" world"', [caret]],
      ['"hello', []], // unterminated quote: a parse error, never an FTS5 one (search throws on the parse)
      ["not", [words]],
      ["a*b", [words]],
      ["c-d", [words]],
      ["cach*", [near, plain]],
      ["*", ids],
      ['cache -"NEAR"', [plain]],
    ];
    for (const [query, expected] of cases) {
      if (!parseQuery(query).ok) {
        expect(expected, query).toEqual([]);
        continue;
      }
      expect((await search(ws, query)).sort(), query).toEqual([...expected].sort());
    }
  });

  it("random user text never makes an FTS5 or SQL error", async () => {
    const ws = await setup();
    await createIssues(ws, [{ title: "Some text: with NEAR and \"quotes\"", description: "x^y * (a OR b)" }]);
    const ctx = await contextOf(ws);
    let a = 7;
    const rnd = () => ((a = (Math.imul(a, 1103515245) + 12345) >>> 0) / 4294967296);
    const ALPHABET = 'abcNEAR AND OR NOT "*^:()-+{}[],.!é';
    const statements: { sql: string; params: unknown[] }[] = [];
    for (let i = 0; i < 200; i++) {
      let s = "";
      for (let k = 0, n = 1 + Math.floor(rnd() * 20); k < n; k++) s += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
      const parsed = parseQuery(s);
      if (!parsed.ok) continue;
      const q = resolveQuery(parsed.ast, ctx);
      statements.push(compileToSql(q, { projectIds: [ws.projectId], includeArchived: true, limit: 50 }));
      statements.push(compileFacetSql(q, "label", { projectIds: [ws.projectId], includeArchived: true }));
    }
    expect(statements.length).toBeGreaterThan(100);
    await runInDurableObject(ws.stub, (_i, state) => {
      for (const { sql, params } of statements) expect(() => state.storage.sql.exec(sql, ...params).toArray(), sql).not.toThrow();
    });
  });

  it("!!! is dropped and foo-bar is one phrase", async () => {
    const ws = await setup();
    const [adjacent, apart, other] = await createIssues(ws, [
      { title: "foo bar menu" },
      { title: "bar then foo", description: "foo and bar" },
      { title: "nothing" },
    ]);
    expect(await search(ws, "foo-bar")).toEqual([adjacent]);
    expect((await search(ws, "foo bar")).sort()).toEqual([adjacent, apart].sort());
    expect((await search(ws, "!!!")).sort()).toEqual([adjacent, apart, other].sort());
    expect(await search(ws, "-!!!")).toEqual([]);
    expect(await search(ws, "!!! foo-bar")).toEqual([adjacent]);
  });

  it("label: compiles to an IN subquery on the label", async () => {
    const ws = await setup();
    const [bug, both, none] = await createIssues(ws, [{ title: "one" }, { title: "two" }, { title: "three" }]);
    const labels = { bug: crypto.randomUUID(), ui: crypto.randomUUID() };
    await okSubmit(ws.stub, as(ws.owner), { id: crypto.randomUUID(), projectId: null, ops: [
      { kind: "label.create", labelId: labels.bug, name: "Bug", color: "red" },
      { kind: "label.create", labelId: labels.ui, name: "UI", color: "blue" },
    ] });
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId,
      { kind: "issue.addLabel", issueId: bug!, labelId: labels.bug },
      { kind: "issue.addLabel", issueId: both!, labelId: labels.bug },
      { kind: "issue.addLabel", issueId: both!, labelId: labels.ui },
    ));
    const sorted = (xs: (string | undefined)[]) => [...xs].sort();
    expect((await search(ws, "label: bug")).sort()).toEqual(sorted([bug, both]));
    expect(await search(ws, "label: -bug")).toEqual([none]);
    expect((await search(ws, "label: ui, empty")).sort()).toEqual(sorted([both, none]));
    expect((await search(ws, "-label: ui")).sort()).toEqual(sorted([bug, none]));
    expect((await search(ws, "label: -ui, empty")).sort()).toEqual(sorted([bug]));
    // The facet: an issue with two labels counts under both, no labels is the NULL bucket.
    const q = resolveQuery((parseQuery("") as { ok: true; ast: never }).ast, await contextOf(ws));
    const { sql, params } = compileFacetSql(q, "label", { projectIds: [ws.projectId], includeArchived: false });
    const counts = await runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ value: string | null; count: number }>(sql, ...params).toArray());
    expect(Object.fromEntries(counts.map((c) => [c.value ?? "none", c.count]))).toEqual({ [labels.bug]: 2, [labels.ui]: 1, none: 1 });
    // The label's issues are listed once (a scan of issue_labels and a Bloom filter), then probed per candidate.
    const byLabel = compileToSql(resolveQuery((parseQuery("label: bug") as { ok: true; ast: never }).ast, await contextOf(ws)), {
      projectIds: [ws.projectId],
      includeArchived: false,
      limit: 50,
    });
    const plan = await runInDurableObject(ws.stub, (_i, state) =>
      state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${byLabel.sql}`, ...byLabel.params)
        .toArray()
        .map((r) => r.detail)
        .join(" | "),
    );
    expect(plan).toMatch(/LIST SUBQUERY \d+ \| SCAN issue_labels/);
    expect(plan).not.toMatch(/USING PRIMARY KEY \(issue_id=\? AND label_id=\?\)/);
  });

  it("free-text pages are ordered by rank with an offset, capped at 10 pages", async () => {
    const ws = await setup();
    // 120 matches whose rank differs: "widget" said 1-4 times in a description of fixed length.
    const ids = await createIssues(
      ws,
      Array.from({ length: 120 }, (_, i) => ({ title: `Issue ${i}`, description: `${"widget ".repeat(1 + (i % 4))}${"filler ".repeat(4 - (i % 4))}` })),
    );
    const pages = [await search(ws, "widget"), await search(ws, "widget", { offset: 50 }), await search(ws, "widget", { offset: 100 })];
    expect(pages.map((p) => p.length)).toEqual([50, 50, 20]);
    const all = pages.flat();
    expect(new Set(all).size).toBe(120);
    expect(new Set(all)).toEqual(new Set(ids));
    // The order is FTS5's rank (bm25), then id.
    const ranked = await runInDurableObject(ws.stub, (_i, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT i.id FROM issues_fts f JOIN issues i ON i.rowid = f.rowid WHERE issues_fts MATCH 'widget' ORDER BY f.rank, i.id")
        .toArray()
        .map((r) => r.id),
    );
    expect(all).toEqual(ranked);
    await expect(search(ws, "widget", { offset: 500 })).rejects.toThrow(RangeError);
  });
});

describe("the FTS5 backfill", () => {
  it("migration v9 creates the index and triggers and records the backfill, writing nothing per issue", async () => {
    const run = async (issues: number) => {
      const ws = await setup();
      await createIssues(ws, Array.from({ length: issues }, (_, i) => ({ title: `T ${i}` })));
      return runInDurableObject(ws.stub, (_i, state) => {
        const sql = state.storage.sql;
        undoV9(sql);
        sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
        const perStatement: number[] = [];
        const counting = {
          exec: (query: string, ...bindings: unknown[]) => {
            const cursor = sql.exec(query, ...bindings);
            const rows = cursor.toArray();
            perStatement.push(cursor.rowsWritten);
            return { ...cursor, toArray: () => rows, one: () => rows[0] };
          },
        } as unknown as SqlStorage;
        WORKSPACE_MIGRATIONS.find((m) => m.version === 9)!.up(counting);
        const maxRowid = sql.exec<{ n: number }>("SELECT coalesce(max(rowid), 0) AS n FROM issues").one().n;
        return { perStatement, state: readFtsBackfill(sql)!, maxRowid, indexed: sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues_fts_docsize").one().n };
      });
    };
    const empty = await run(0);
    expect(empty.state).toMatchObject({ upTo: 0, done: 0, rowsToday: 0 });
    const full = await run(40);
    expect(full.state).toMatchObject({ upTo: full.maxRowid, done: 0, rowsToday: 0 });
    expect(full.maxRowid).toBeGreaterThanOrEqual(40);
    expect(full.indexed).toBe(0);
    expect(full.perStatement).toEqual(empty.perStatement);
  });

  it("a fresh object's backfill is done at once", async () => {
    const ws = await setup();
    expect(await backfillOf(ws.stub)).toMatchObject({ upTo: 0, done: 0 });
    await runInDurableObject(ws.stub, (_i, state) => {
      expect(() => assertFtsReady(state.storage.sql)).not.toThrow();
      expect(ftsBackfillStep(state.storage)).toBeNull();
    });
  });

  it("editing an issue the backfill has not reached keeps the index consistent", async () => {
    const ws = await setup();
    const ids = await createIssues(ws, Array.from({ length: 30 }, (_, i) => ({ title: `Alpha ${i}`, description: `desc${i} body` })));
    const before = await remigrate(ws.stub);
    expect(before.done).toBe(0);
    // A third indexed; the rest not reached yet.
    await runInDurableObject(ws.stub, (_i, state) => {
      expect(ftsBackfillBatch(state.storage, { maxRows: 10 }).indexed).toBe(10);
      // Not complete: the index lacks rows its content table has, which the check sees.
      expect(() => integrityCheck(state.storage.sql)).toThrow();
    });
    const mid = await backfillOf(ws.stub);
    expect(mid.done).toBeGreaterThan(0);
    expect(mid.done).toBeLessThan(mid.upTo);

    const update = (i: number, patch: Extract<Op, { kind: "issue.update" }>["patch"]) =>
      okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId: ids[i]!, patch }));
    // Each kind of edit, once on an indexed issue (low index) and once on one the backfill has not reached.
    for (const i of [2, 20]) await update(i, { title: `Renamed ${i}` });
    for (const i of [4, 22]) await update(i, { description: `rewritten${i}` });
    for (const i of [6, 24]) await update(i, { stateId: ws.states["in progress"]!, priority: 2 });
    for (const i of [8, 26]) await update(i, { title: `Both ${i}`, description: `both${i}`, priority: 1 });
    for (const i of [7, 23]) await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.delete", issueId: ids[i]! }));
    // New issues land above upTo and are indexed by the trigger.
    const [fresh1, fresh2] = await createIssues(ws, [{ title: "Fresh one" }, { title: "Fresh two" }]);
    await runInDurableObject(ws.stub, (_i, state) => {
      const sql = state.storage.sql;
      // Hard deletes (Task 4.2's purge): one indexed, one not reached, and the new ones above upTo.
      for (const i of [9, 25]) sql.exec("DELETE FROM issues WHERE id = ?", ids[i]!);
      sql.exec("DELETE FROM issues WHERE id IN (?, ?)", fresh1!, fresh2!);
      // The largest rowid is now the last old issue, not reached: deleting it makes SQLite reuse its rowid,
      // which lies in (done, upTo], so the insert trigger skips it and the backfill indexes it.
      sql.exec("DELETE FROM issues WHERE id = ?", ids[29]!);
    });
    const [reused] = await createIssues(ws, [{ title: "Reused rowid" }]);
    const rowid = await runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ r: number }>("SELECT rowid AS r FROM issues WHERE id = ?", reused!).one().r);
    expect(rowid).toBeGreaterThan(mid.done);
    expect(rowid).toBeLessThanOrEqual(mid.upTo);
    expect(await search(ws, "reused")).toEqual([]); // not indexed yet

    await runInDurableObject(ws.stub, (_i, state) => {
      let guard = 0;
      while (ftsBackfillBatch(state.storage, { maxRows: 7 }).next !== null) expect(guard++).toBeLessThan(10);
      expect(() => integrityCheck(state.storage.sql)).not.toThrow();
    });
    expect(await backfillOf(ws.stub)).toMatchObject({ done: mid.upTo, upTo: mid.upTo });
    expect(await search(ws, "renamed")).toHaveLength(2);
    expect(await search(ws, "alpha-2")).toEqual([]); // renamed away
    expect(await search(ws, "rewritten22")).toEqual([ids[22]]);
    expect(await search(ws, "desc22")).toEqual([]);
    expect((await search(ws, "both*")).sort()).toEqual([ids[8], ids[26]].sort());
    expect(await search(ws, "desc24")).toEqual([ids[24]]);
    expect(await search(ws, "desc25")).toEqual([]);
    expect(await search(ws, "fresh")).toEqual([]);
    expect(await search(ws, "reused")).toEqual([reused]);
    expect(await search(ws, "desc23")).toEqual([]); // soft-deleted: indexed, never shown
  });

  it("free-text search during the backfill is refused with index_building", async () => {
    const ws = await setup();
    await createIssues(ws, Array.from({ length: 20 }, (_, i) => ({ title: `Gamma ${i}` })));
    const { upTo } = await remigrate(ws.stub);
    await runInDurableObject(ws.stub, (_i, state) => {
      const sql = state.storage.sql;
      const progress = () => {
        try {
          assertFtsReady(sql);
          return null;
        } catch (e) {
          expect(e).toBeInstanceOf(IndexBuildingError);
          return (e as IndexBuildingError).progress;
        }
      };
      expect(progress()).toBe(0);
      ftsBackfillBatch(state.storage, { maxRows: 5 });
      expect(progress()).toBe(readFtsBackfill(sql)!.done / upTo);
      expect(progress()).toBeGreaterThan(0);
      expect(progress()).toBeLessThan(1);
      while (ftsBackfillStep(state.storage) !== null);
      expect(progress()).toBeNull();
    });
  });

  it("the backfill and the session-expiry alarm both run", async () => {
    const ws = await setup();
    await createIssues(ws, Array.from({ length: 12 }, (_, i) => ({ title: `Delta ${i}` })));
    const sock = await openSocket(ws.workspaceId, (await signIn(ws.owner)).cookie);
    const keeper = uid("keeper");
    const keep = await openSocket(ws.workspaceId, await addMember(ws.workspaceId, keeper));
    for (const s of [sock, keep]) {
      s.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
      await s.next((m) => m.t === "caught-up");
    }
    const { upTo } = await remigrate(ws.stub);
    const keepExpiry = await runInDurableObject(ws.stub, (_i, state) => {
      let expiry = 0;
      for (const s of state.getWebSockets()) {
        const att = s.deserializeAttachment() as { userId: string; sessionExpiresAt: number };
        if (att.userId === ws.owner) s.serializeAttachment({ ...att, sessionExpiresAt: Date.now() - 1 });
        else expiry = att.sessionExpiresAt;
      }
      return expiry;
    });
    expect(await runDurableObjectAlarm(ws.stub)).toBe(true);
    // The hub closed the expired socket, and the same alarm ran a backfill batch.
    expect((await sock.closed).code).toBe(4401);
    expect(await backfillOf(ws.stub)).toMatchObject({ done: upTo, upTo });
    // One alarm for the earliest job left: the backfill is done, so the other socket's expiry.
    expect(await runInDurableObject(ws.stub, (_i, state) => state.storage.getAlarm())).toBe(keepExpiry);
    keep.close();
  });

  it("a migrated object arms its first backfill alarm and the alarms finish the index", async () => {
    const ws = await setup();
    await createIssues(ws, Array.from({ length: FTS_BACKFILL_BATCH_ROWS + 30 }, (_, i) => ({ title: `Epsilon ${i}` })));
    const { upTo } = await remigrate(ws.stub);
    // The next constructor (the deploy's first wake) arms the alarm; each alarm runs one batch and asks for the next.
    await evictDurableObject(ws.stub);
    const woke = await runInDurableObject(ws.stub, async (_i, state) => ({ alarm: await state.storage.getAlarm(), done: readFtsBackfill(state.storage.sql)!.done }));
    // Armed, unless Miniflare already fired it (it runs an alarm set for now on its own) and a batch ran.
    expect(woke.alarm !== null || woke.done > 0).toBe(true);
    for (let i = 0; i < 20 && (await backfillOf(ws.stub)).done < upTo; i++) {
      // Miniflare may already be running an alarm set for now; either way the backfill moves on.
      await runDurableObjectAlarm(ws.stub);
    }
    expect(await backfillOf(ws.stub)).toMatchObject({ done: upTo });
    await runInDurableObject(ws.stub, (_i, state) => integrityCheck(state.storage.sql));
    expect(await search(ws, "epsilon")).toHaveLength(50);
  });

  it("the backfill stops at FTS_BACKFILL_ROWS_PER_DAY and resumes the next UTC day", async () => {
    const ws = await setup();
    const total = FTS_BACKFILL_ROWS_PER_DAY + 50;
    const { upTo } = await runInDurableObject(ws.stub, (_i, state) => {
      const sql = state.storage.sql;
      undoV9(sql);
      sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
      sql.exec(
        `WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM n WHERE x < ?)
         INSERT INTO issues (id, project_id, number, title, description, created_at, updated_at)
         SELECT 'bulk-' || x, ?, x, 'Bulk issue ' || x, 'Steps to reproduce the cache error number ' || x, 0, 0 FROM n`,
        total,
        ws.projectId,
      );
      migrate(state.storage, WORKSPACE_MIGRATIONS);
      return readFtsBackfill(sql)!;
    });
    const day1 = Date.UTC(2026, 11, 14, 22, 0, 0);
    const day2 = Date.UTC(2026, 11, 15);
    const { steps, rows, last, again } = await runInDurableObject(ws.stub, (_i, state) => {
      let steps = 0;
      let rows = 0;
      let next: number | null = day1;
      // Each step is one alarm on day 1, until the backfill asks for the next day.
      while (next !== null && next < day2) {
        const b = ftsBackfillBatch(state.storage, { now: day1 + steps });
        rows += b.rowsWritten;
        next = b.next;
        steps++;
        if (steps > 1000) throw new Error("runaway");
      }
      // Spent: another alarm on day 1 writes nothing and asks for day 2 again.
      const again = ftsBackfillBatch(state.storage, { now: day1 + 3_600_000 });
      return { steps, rows, last: next, again };
    });
    expect(last).toBe(day2);
    expect(again).toEqual({ indexed: 0, rowsWritten: 0, next: day2 });
    const capped = await backfillOf(ws.stub);
    expect(capped).toMatchObject({ rowsToday: FTS_BACKFILL_ROWS_PER_DAY, day: "2026-12-14", upTo });
    expect(capped.done).toBeLessThan(upTo);
    // 1 counted row per issue indexed, plus the meta row per batch.
    expect(rows).toBe(FTS_BACKFILL_ROWS_PER_DAY + steps);
    expect(await runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues_fts_docsize").one().n)).toBe(FTS_BACKFILL_ROWS_PER_DAY);

    // Day 2: the rest, then done.
    const done = await runInDurableObject(ws.stub, (_i, state) => {
      let next: number | null = day2;
      let guard = 0;
      while (next !== null) {
        next = ftsBackfillStep(state.storage, day2 + guard);
        if (++guard > 100) throw new Error("runaway");
      }
      integrityCheck(state.storage.sql);
      return readFtsBackfill(state.storage.sql)!;
    });
    expect(done).toMatchObject({ done: upTo, upTo, day: "2026-12-15", rowsToday: total - FTS_BACKFILL_ROWS_PER_DAY });
  });
});
