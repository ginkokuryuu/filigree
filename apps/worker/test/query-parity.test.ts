// Task 3.5: the client compiler (`compileToPredicate` over the rows as the store holds them, with a token cache)
// and the server compiler (`compileToSql` in the object's SQLite, real FTS5) return the same issues. One object
// holds the whole fixture (packages/query/test/parity-cases.ts), built through the object's write paths: dev seed
// rows and apply. The index is then rebuilt as a deploy would (migration v9 again, backfill), with edits made
// while the backfill is half done; structured queries are compared mid-backfill, everything after it.
import { env, runInDurableObject } from "cloudflare:test";
import { labelNameKey, type Issue } from "@filigree/domain";
import {
  compileToPredicate,
  compileToSql,
  createTokenCache,
  hasFreeText,
  memberNameIndex,
  parseQuery,
  resolveQuery,
  type QueryIssue,
  type ResolveContext,
  type ResolvedQuery,
} from "@filigree/query";
import {
  PARITY_ARCHIVED_LABEL,
  PARITY_CASES,
  PARITY_ISSUES,
  PARITY_LABELS,
  PARITY_MEMBERS,
  PARITY_NOW,
  PARITY_RANDOM_COUNT,
  PARITY_RANDOM_SEED,
  type ParityCase,
  type ParityIssue,
  type ParityLabel,
  type ParityMember,
} from "@filigree/query/test/parity-cases";
import { randomQueries } from "@filigree/query/test/random-query";
import type { Actor, Op, Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { assertFtsReady, ftsBackfillBatch, ftsBackfillStep, IndexBuildingError, readFtsBackfill } from "../src/workspace/fts-backfill";
import { migrate } from "../src/workspace/migrate";
import { rowToEntity, type ColumnRow } from "../src/workspace/rows";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { createWorkspace, okSubmit, undoV9, type Stub } from "./helpers";

const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Fixture = {
  stub: Stub;
  projectIds: string[];
  members: Record<ParityMember, string>;
  labels: Record<ParityLabel, string>;
  /** Fixture name -> issue id, and back. */
  ids: Map<string, string>;
  names: Map<string, string>;
};

/** The object's rows as the client's store holds them (the snapshot's mapping): issues and their label sets. */
type View = { issues: QueryIssue[]; labels: Map<string, Set<string>> };

/** One comparison: a resolved query with one `includeArchived` value. */
type Run = { label: string; q: ResolvedQuery; includeArchived: boolean };

async function build(): Promise<Fixture> {
  const ownerId = `owner-${crypto.randomUUID().slice(0, 8)}`;
  const { workspaceId, projectId: webId } = await createWorkspace(ownerId);
  const stub = workspaceStub(env, workspaceId);
  const members = { me: ownerId } as Record<ParityMember, string>;
  for (const key of Object.keys(PARITY_MEMBERS) as ParityMember[]) {
    if (key !== "me") members[key] = `${key}-${crypto.randomUUID().slice(0, 8)}`;
    const ok = await stub.devAddMember({ userId: members[key], role: key === "me" ? "owner" : "member", name: PARITY_MEMBERS[key], image: null, projectIds: [] });
    expect(ok).toBe(true);
  }
  const owner = as(ownerId);
  const apiId = crypto.randomUUID();
  await okSubmit(stub, owner, tx(null, { kind: "project.create", projectId: apiId, key: "API", name: "Api", visibility: "workspace" }));
  const labels = {} as Record<ParityLabel, string>;
  const labelOps: Op[] = [];
  for (const key of Object.keys(PARITY_LABELS) as ParityLabel[]) {
    labels[key] = crypto.randomUUID();
    labelOps.push({ kind: "label.create", labelId: labels[key], name: PARITY_LABELS[key], color: "blue" });
  }
  await okSubmit(stub, owner, tx(null, ...labelOps));
  const states = await runInDurableObject(stub, (_i, state) => {
    const out = new Map<string, string>();
    for (const s of state.storage.sql.exec<{ id: string; project_id: string; name: string }>("SELECT id, project_id, name FROM workflow_states").toArray()) {
      out.set(`${s.project_id}/${s.name}`, s.id);
    }
    return out;
  });
  const projectOf = (it: ParityIssue) => (it.project === "WEB" ? webId : apiId);
  const stateOf = (it: ParityIssue) => {
    const id = states.get(`${projectOf(it)}/${it.state}`);
    if (id === undefined) throw new Error(`no state ${it.state} in ${it.project}`);
    return id;
  };
  const ids = new Map<string, string>();
  for (const it of PARITY_ISSUES) ids.set(it.name, crypto.randomUUID());

  // API issues: issue.create by their creator, then their labels.
  for (const it of PARITY_ISSUES) {
    if (it.project !== "API" || it.createdLate) continue;
    await createApiIssue(stub, it, ids.get(it.name)!, apiId, stateOf(it), members, labels, owner);
  }
  // WEB issues: dev seed rows (their own numbers, timestamps, deleted and archived state), then their links.
  const web = PARITY_ISSUES.filter((it): it is Extract<ParityIssue, { project: "WEB" }> => it.project === "WEB");
  await stub.devSeedRows(
    "issues",
    web.map((it) => ({
      id: ids.get(it.name)!,
      project_id: webId,
      number: it.number,
      title: it.title,
      description: it.description,
      state_id: stateOf(it),
      assignee_id: it.assignee === null ? null : members[it.assignee],
      creator_id: members[it.creator],
      created_at: it.createdAt,
      updated_at: it.updatedAt,
      priority: it.priority,
      deleted_at: it.deleted ? it.updatedAt : null,
      deleted_by: it.deleted ? members.me : null,
      archived_at: it.archived ? it.updatedAt : null,
    })),
  );
  await stub.devSeedRows(
    "issue_labels",
    web.flatMap((it) => it.labels.map((l) => ({ issue_id: ids.get(it.name)!, label_id: labels[l], project_id: webId }))),
  );
  // An archived label stays on its issues.
  await okSubmit(stub, owner, tx(null, { kind: "label.archive", labelId: labels[PARITY_ARCHIVED_LABEL], archived: true }));
  const names = new Map([...ids].map(([name, id]) => [id, name]));
  return { stub, projectIds: [webId, apiId], members, labels, ids, names };
}

async function createApiIssue(
  stub: Stub,
  it: ParityIssue,
  issueId: string,
  apiId: string,
  stateId: string,
  members: Record<ParityMember, string>,
  labels: Record<ParityLabel, string>,
  owner: Actor,
): Promise<void> {
  await okSubmit(
    stub,
    as(members[it.creator]),
    tx(apiId, {
      kind: "issue.create",
      issueId,
      projectId: apiId,
      title: it.title,
      description: it.description,
      stateId,
      assigneeId: it.assignee === null ? null : members[it.assignee],
      priority: it.priority,
    }),
  );
  if (it.labels.length > 0) {
    await okSubmit(stub, owner, tx(apiId, ...it.labels.map((l): Op => ({ kind: "issue.addLabel", issueId, labelId: labels[l] }))));
  }
}

/** The fixture's `later` edits and late creates, through apply. */
async function applyLater(fx: Fixture): Promise<void> {
  const owner = as(fx.members.me);
  const [webId, apiId] = fx.projectIds as [string, string];
  for (const it of PARITY_ISSUES) {
    const issueId = fx.ids.get(it.name)!;
    const projectId = it.project === "WEB" ? webId : apiId;
    if (it.project === "API" && it.createdLate) {
      const stateId = await runInDurableObject(fx.stub, (_i, state) =>
        state.storage.sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? AND name = ?", apiId, it.state).one().id,
      );
      // The label it carries was created before; only `old` is archived.
      await createApiIssue(fx.stub, it, issueId, apiId, stateId, fx.members, fx.labels, owner);
    }
    const later = it.later;
    if (!later) continue;
    const patch = { ...(later.title === undefined ? {} : { title: later.title }), ...(later.description === undefined ? {} : { description: later.description }) };
    if (Object.keys(patch).length > 0) await okSubmit(fx.stub, owner, tx(projectId, { kind: "issue.update", issueId, patch }));
    for (const l of later.addLabels ?? []) await okSubmit(fx.stub, owner, tx(projectId, { kind: "issue.addLabel", issueId, labelId: fx.labels[l] }));
    if (later.archived) await okSubmit(fx.stub, owner, tx(projectId, { kind: "issue.archive", issueId, archived: true }));
    if (later.deleted) await okSubmit(fx.stub, owner, tx(projectId, { kind: "issue.delete", issueId }));
  }
}

/** The context the queries resolve against, from the object's own rows, at PARITY_NOW. */
async function contextOf(fx: Fixture): Promise<ResolveContext> {
  return runInDurableObject(fx.stub, (_i, state) => {
    const sql = state.storage.sql;
    const statesByName = new Map<string, string[]>();
    for (const s of sql.exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states").toArray()) {
      const key = s.name.toLowerCase();
      statesByName.set(key, [...(statesByName.get(key) ?? []), s.id]);
    }
    return {
      me: fx.members.me,
      now: PARITY_NOW,
      projectsByKey: new Map(sql.exec<{ id: string; key: string }>("SELECT id, key FROM projects").toArray().map((p) => [p.key, p.id])),
      membersByName: memberNameIndex(sql.exec<{ user_id: string; name: string }>("SELECT user_id, name FROM members").toArray().map((m) => ({ id: m.user_id, name: m.name }))),
      statesByName,
      labelsByName: new Map(sql.exec<{ id: string; name: string }>("SELECT id, name FROM labels").toArray().map((l) => [labelNameKey(l.name), l.id])),
    };
  });
}

async function viewOf(fx: Fixture): Promise<View> {
  return runInDurableObject(fx.stub, (_i, state) => {
    const sql = state.storage.sql;
    const issues = sql.exec<ColumnRow>("SELECT * FROM issues").toArray().map((r): Issue => rowToEntity("issue", r));
    const labels = new Map<string, Set<string>>();
    for (const r of sql.exec<ColumnRow>("SELECT * FROM issue_labels").toArray()) {
      const link = rowToEntity("issue_label", r);
      const set = labels.get(link.issueId) ?? new Set<string>();
      set.add(link.labelId);
      labels.set(link.issueId, set);
    }
    return { issues, labels };
  });
}

function resolveText(query: string, ctx: ResolveContext): ResolvedQuery | null {
  const parsed = parseQuery(query);
  return parsed.ok ? resolveQuery(parsed.ast, ctx) : null;
}

const both = (label: string, q: ResolvedQuery): Run[] => [
  { label, q, includeArchived: false },
  { label, q, includeArchived: true },
];

/** The client's answer per run, one token cache across them all (as the store keeps one). */
function clientIds(view: View, runs: readonly Run[], tokensOf: ReturnType<typeof createTokenCache>["tokensOf"]): string[][] {
  return runs.map((run) => {
    const pred = compileToPredicate(run.q, { tokensOf, includeArchived: run.includeArchived });
    return view.issues.filter((i) => pred(i, view.labels.get(i.id))).map((i) => i.id).sort();
  });
}

/** The server's answer per run, all in one visit to the object. The page is big enough to hold any answer. */
async function serverIds(fx: Fixture, runs: readonly Run[]): Promise<string[][]> {
  const statements = runs.map((run) => compileToSql(run.q, { projectIds: fx.projectIds, includeArchived: run.includeArchived, limit: 1000 }));
  const answers = await runInDurableObject(fx.stub, (_i, state) =>
    statements.map(({ sql, params }) => state.storage.sql.exec<{ id: string }>(sql, ...params).toArray().map((r) => r.id).sort()),
  );
  // Sets are compared below, so a row returned twice would go unseen there.
  answers.forEach((ids, k) => expect(new Set(ids).size, `${runs[k]!.label}: a row returned twice`).toBe(ids.length));
  return answers;
}

/** Every run where the two answers differ, with the issues only one side returned (fixture names). */
function mismatches(fx: Fixture, runs: readonly Run[], client: string[][], server: string[][]) {
  const out: { query: string; includeArchived: boolean; onlyClient: string[]; onlyServer: string[] }[] = [];
  runs.forEach((run, k) => {
    const c = new Set(client[k]);
    const s = new Set(server[k]);
    const onlyClient = [...c].filter((id) => !s.has(id)).map((id) => fx.names.get(id) ?? id);
    const onlyServer = [...s].filter((id) => !c.has(id)).map((id) => fx.names.get(id) ?? id);
    if (onlyClient.length > 0 || onlyServer.length > 0) out.push({ query: run.label, includeArchived: run.includeArchived, onlyClient, onlyServer });
  });
  return out;
}

describe("compiler parity", () => {
  it("client and server compilers return the same issues", async () => {
    const fx = await build();
    expect(PARITY_CASES.length).toBeGreaterThanOrEqual(40);

    // A deploy of v9 onto these issues: the index is dropped and built again by the backfill, part of the way.
    await runInDurableObject(fx.stub, (_i, state) => {
      const sql = state.storage.sql;
      undoV9(sql);
      sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 8, to: WORKSPACE_MIGRATIONS.at(-1)!.version });
      expect(ftsBackfillBatch(state.storage, { maxRows: 10 }).indexed).toBe(10);
    });
    // Edits while it is half done: some on rows already indexed (the triggers), some on rows not reached yet
    // (the backfill), and a create above `upTo` (the insert trigger).
    await applyLater(fx);
    const mid = await runInDurableObject(fx.stub, (_i, state) => readFtsBackfill(state.storage.sql)!);
    expect(mid.done).toBeGreaterThan(0);
    expect(mid.done).toBeLessThan(mid.upTo);

    const ctx = await contextOf(fx);
    const cache = createTokenCache();
    const hand = PARITY_CASES.map((c): { c: ParityCase; q: ResolvedQuery } => {
      const q = resolveText(c.query, ctx);
      if (q === null) throw new Error(`parity case does not parse: ${c.query}`);
      return { c, q };
    });
    // The random run: the generator's pieces glued (mostly long words and broken input), then the same seed with a
    // space between pieces (mostly well-formed queries, so more answers that are neither empty nor everything).
    const randomSet = (sep: string) =>
      randomQueries(PARITY_RANDOM_SEED, PARITY_RANDOM_COUNT, sep).flatMap((query) => {
        const q = resolveText(query, ctx);
        return q === null ? [] : [{ query, q }];
      });
    const glued = randomSet("");
    const spaced = randomSet(" ");
    const all = [...hand.map(({ c, q }) => ({ query: c.query, q })), ...glued, ...spaced];

    // Mid-backfill: structured queries run and agree; free text is refused with index_building.
    const structured = all.filter((x) => !hasFreeText(x.q)).flatMap((x) => both(x.query, x.q));
    expect(structured.length).toBeGreaterThan(80);
    await runInDurableObject(fx.stub, (_i, state) => {
      expect(() => assertFtsReady(state.storage.sql)).toThrow(IndexBuildingError);
    });
    const midView = await viewOf(fx);
    expect(mismatches(fx, structured, clientIds(midView, structured, cache.tokensOf), await serverIds(fx, structured))).toEqual([]);

    // The backfill finishes; FTS5 agrees with its content table.
    await runInDurableObject(fx.stub, (_i, state) => {
      let guard = 0;
      while (ftsBackfillStep(state.storage) !== null) expect(guard++).toBeLessThan(10);
      expect(() => assertFtsReady(state.storage.sql)).not.toThrow();
      state.storage.sql.exec("INSERT INTO issues_fts (issues_fts, rank) VALUES ('integrity-check', 1)");
    });

    // Every case and every random query that parses, with and without includeArchived.
    const view = await viewOf(fx);
    const runs = all.flatMap((x) => both(x.query, x.q));
    const client = clientIds(view, runs, cache.tokensOf);
    const server = await serverIds(fx, runs);
    expect(mismatches(fx, runs, client, server)).toEqual([]);

    // The cases that pin what the fixture is for, so the two compilers cannot agree on a wrong answer.
    const live = view.issues.filter((i) => i.deletedAt === null && i.archivedAt === null).map((i) => fx.names.get(i.id)!).sort();
    const liveOrArchived = view.issues.filter((i) => i.deletedAt === null).map((i) => fx.names.get(i.id)!).sort();
    const named = (k: number) => client[k]!.map((id) => fx.names.get(id)!).sort();
    hand.forEach(({ c }, k) => {
      const expected = (e: readonly string[] | "all", every: string[]) => (e === "all" ? every : [...e].sort());
      if (c.expect !== undefined) expect(named(2 * k), c.query).toEqual(expected(c.expect, live));
      if (c.expectArchived !== undefined) expect(named(2 * k + 1), `${c.query} (includeArchived)`).toEqual(expected(c.expectArchived, liveOrArchived));
    });

    // The run's shape: how many answers are neither empty nor every issue the run could see. Printed for the
    // report, and floors so the oracle stays sharp (cases that only ever return nothing or everything test little).
    let from = 0;
    const stats = [hand, glued, spaced].map((set) => {
      const to = from + 2 * set.length;
      const proper = runs.slice(from, to).filter((r, k) => {
        const n = server[from + k]!.length;
        return n > 0 && n < (r.includeArchived ? liveOrArchived : live).length;
      }).length;
      from = to;
      return { parsed: set.length, freeText: set.filter((x) => hasFreeText(x.q)).length, runs: 2 * set.length, proper };
    });
    const [handStats, gluedStats, spacedStats] = stats as [(typeof stats)[0], (typeof stats)[0], (typeof stats)[0]];
    console.log(
      `parity: cases ${JSON.stringify(handStats)}; random of ${PARITY_RANDOM_COUNT} (seed ${PARITY_RANDOM_SEED}): glued ${JSON.stringify(gluedStats)}, ` +
        `spaced ${JSON.stringify(spacedStats)}; mid-backfill ${structured.length} structured runs (done ${mid.done} of ${mid.upTo})`,
    );
    expect(gluedStats.parsed).toBeGreaterThan(100);
    expect(spacedStats.proper).toBeGreaterThan(100);
  });
});
