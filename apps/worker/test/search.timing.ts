// Task 3.6: one search or facets RPC against the 10 ms CPU limit, on an object shaped like the staging `loadtest`
// one: 5,000 issues of the seed's text, 40 members, the default states, and (from the `perf` preset's generator)
// six labels on about half the issues, every issue indexed by FTS5. Timed as in fts-backfill.timing.ts: the
// host's search runs synchronously over SQLite with no I/O to wait on, so its wall time here is its CPU time on
// this machine. Of 9 timed calls after a warm-up, the 8th fastest must be at or under the 7 ms design line
// (decision 0002). Timed: the worst structured pages, the free-text page that matches about 20 % of the issues
// (bm25 ranks the whole match set on every page), and facets calls. Most of these read most of the 5,000 issue
// rows (about 1 µs a row in rowid order, about 7 µs a row read through an index at random).
import { env, runInDurableObject } from "cloudflare:test";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { parseQuery, QUERY_MAX_TERMS, type FacetField } from "@filigree/query";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { costlyClauses, facetsHost, searchHost, SERVER_SEARCH_MAX_COSTLY_CLAUSES, type HostCursor, type HostSearchPage } from "../src/workspace/search";
import { createWorkspace, type Stub } from "./helpers";

const DESIGN_LINE_MS = 7;
/** The 10 ms CPU limit itself: the line for the cases the controller ruled on (the label facet; queries at both caps). */
const HARD_LIMIT_MS = 10;
const RUNS = 9;
const ISSUES = 5_000;

const seed = generateWorkspace({ ...PRESETS.perf, issuesPerProject: ISSUES });

/** The 8th fastest of 9 runs is at or under `lineMs` (the design line unless a ruling says otherwise); the clock moved. */
function expectUnderLine(times: number[], label: string, lineMs = DESIGN_LINE_MS): void {
  const sorted = [...times].sort((x, y) => x - y);
  const runs = `${label} (ms): ${sorted.map((t) => t.toFixed(2)).join(", ")}`;
  console.log(runs);
  expect(sorted, runs).toHaveLength(RUNS);
  expect(sorted[Math.floor(RUNS / 2)], runs).toBeGreaterThan(0);
  expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(lineMs);
}

type Loaded = { stub: Stub; owner: string; reporter: string };

let loaded: Promise<Loaded> | null = null;

/** One object with the seed's issues, members, labels and links, the states mapped by name; built once. */
function load(): Promise<Loaded> {
  loaded ??= (async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const stateByName = new Map(sql.exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states WHERE project_id = ?", projectId).toArray().map((s) => [s.name, s.id]));
      const stateOf = new Map(seed.workflowStates.map((s) => [s.id, stateByName.get(s.name)!]));
      for (const m of seed.members) {
        sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)", m.user_id, m.role === "owner" ? "admin" : m.role, m.name, m.image, m.joined_at);
      }
      for (const l of seed.labels) sql.exec("INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, NULL)", l.id, l.name, l.color);
      for (const i of seed.issues) {
        sql.exec(
          `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          i.id,
          projectId,
          i.number,
          i.title,
          i.description,
          stateOf.get(i.state_id)!,
          i.assignee_id,
          i.creator_id,
          i.created_at,
          i.updated_at,
          i.priority,
        );
      }
      for (const link of seed.issueLabels) sql.exec("INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES (?, ?, ?)", link.issue_id, link.label_id, projectId);
      sql.exec("UPDATE counters SET issue_counter = ? WHERE project_id = ?", ISSUES, projectId);
      const indexed = sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues_fts_docsize").one().n;
      expect(indexed).toBe(ISSUES);
    });
    return { stub, owner, reporter: seed.members[1]!.name };
  })();
  return loaded;
}

const astOf = (q: string) => {
  const parsed = parseQuery(q);
  if (!parsed.ok) throw new Error(`${q}: ${parsed.error.message}`);
  return parsed.ast;
};

/** 1 warm-up + RUNS timed calls of `searchHost`; the page of the last. */
async function timeSearch(q: string, cursor: HostCursor | null = null): Promise<{ times: number[]; page: HostSearchPage }> {
  const { stub, owner } = await load();
  return runInDurableObject(stub, (_i, state) => {
    const ast = astOf(q);
    const times: number[] = [];
    let page: HostSearchPage | null = null;
    for (let run = 0; run < RUNS + 1; run++) {
      const start = performance.now();
      const answer = searchHost(state.storage.sql, { userId: owner, via: null }, "owner", ast, { projectIds: null, cursor });
      const ms = performance.now() - start;
      if ("error" in answer) throw new Error(`${q}: ${answer.error}`);
      page = answer;
      if (run > 0) times.push(ms);
    }
    return { times, page: page! };
  });
}

async function timeFacets(q: string, field: FacetField): Promise<number[]> {
  const { stub, owner } = await load();
  return runInDurableObject(stub, (_i, state) => {
    const ast = astOf(q);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const start = performance.now();
      const answer = facetsHost(state.storage.sql, { userId: owner, via: null }, "owner", ast, { projectIds: null, field });
      const ms = performance.now() - start;
      if ("error" in answer) throw new Error(`${q}: ${answer.error}`);
      if (run > 0) times.push(ms);
    }
    return times;
  });
}

/** How many issues `q` matches: the sum of its priority facet (every issue has exactly one priority). */
async function matches(q: string): Promise<number> {
  const { stub, owner } = await load();
  return runInDurableObject(stub, (_i, state) => {
    const answer = facetsHost(state.storage.sql, { userId: owner, via: null }, "owner", astOf(q), { projectIds: null, field: "priority" });
    if ("error" in answer) throw new Error(`${q}: ${answer.error}`);
    return answer.counts.reduce((n, c) => n + c.count, 0);
  });
}

// Wall time stands for CPU time only on an otherwise idle machine, so this file is named *.timing.ts and runs
// in the root config's `worker-cpu` project, after every other project; a miss is tried again up to twice.
describe("search RPC CPU", { retry: 2, timeout: 60_000 }, () => {
  it("the worst structured pages stay under 7 ms CPU", async () => {
    const { reporter } = await load();
    // Every issue, first page; labelled issues (EXISTS per row); unlabelled ones with more conditions; rare
    // matches (every row read for a handful); a reporter and an or; then the last keyset page. Each reads the
    // project's rows and sorts the matches by updated_at.
    const queries = [
      "",
      "-label: empty",
      "label: empty -assignee: empty priority: low, high",
      "label: Security priority: urgent created: <2026-04-01",
      `(state: Todo or label: Bug) -state: Done reporter: "${reporter}"`,
    ];
    for (const q of queries) {
      const { times, page } = await timeSearch(q);
      expect(page.mode, q).toBe("keyset");
      expectUnderLine(times, `structured "${q}" (${page.issues.length} on the page, ${await matches(q)} matches)`);
    }
    const last = [...seed.issues].sort((a, b) => b.updated_at - a.updated_at || (a.id < b.id ? -1 : 1))[ISSUES - 51]!;
    const deep = await timeSearch("", { kind: "keyset", updatedAt: last.updated_at, id: last.id });
    expect(deep.page.issues).toHaveLength(50);
    expectUnderLine(deep.times, "structured last page (keyset after the 4,950th issue)");
  });

  it("a free-text page matching about 20 % of the issues stays under 7 ms CPU", async () => {
    const n = await matches("imp*");
    expect(n).toBeGreaterThan(ISSUES * 0.15);
    expect(n).toBeLessThan(ISSUES * 0.25);
    for (const offset of [0, 450]) {
      const { times, page } = await timeSearch("imp*", { kind: "offset", offset });
      expect(page.ranks).not.toBeNull();
      expect(page.issues).toHaveLength(50);
      expectUnderLine(times, `free text "imp*" at offset ${offset} (bm25 over ${n} matches)`);
    }
    const support = await timeSearch("support");
    expectUnderLine(support.times, `free text "support" (bm25 over ${await matches("support")} matches)`);
    const unranked = await timeSearch("-imp*");
    expect(unranked.page.ranks).toBeNull();
    expectUnderLine(unranked.times, `free text "-imp*" (no rank, ${await matches("-imp*")} matches)`);
  });

  it("facets stay under 7 ms CPU (the label facet of every issue under 10 ms)", async () => {
    for (const [q, field, lineMs] of [
      // Controller ruling (Task 3.6, task-3.6-report.md "Quiet re-measure"): at 5,000 issues this case measured
      // 7-9 ms, so it is held to the 10 ms hard limit rather than the 7 ms design line. Task 3.7 counts live
      // facets on the client, so the server facets path serves only "Include archived" and MCP.
      ["", "label", HARD_LIMIT_MS],
      ["", "assignee", DESIGN_LINE_MS],
      ["imp*", "assignee", DESIGN_LINE_MS],
      ["-label: empty", "state", DESIGN_LINE_MS],
    ] as const) {
      expectUnderLine(await timeFacets(q, field), `facets ${field} of "${q}"`, lineMs);
    }
  });

  it("the worst queries at both caps (QUERY_MAX_TERMS terms, SERVER_SEARCH_MAX_COSTLY_CLAUSES) stay under 10 ms", async () => {
    // Controller ruling (Task 3.6, fix round 1): at both caps a server search is held to the 10 ms hard limit, not
    // the 7 ms design line. The costly-clause cap was chosen by this test: at 3, "3 -label + 29 structured" measured
    // 11 ms (8th of 9), so it is 2. The shapes are every one measured at the caps; each is exactly 32 terms where
    // it can be, its costly clauses at the cap, the rest structured clauses or ranked free text (neither costly).
    const c = SERVER_SEARCH_MAX_COSTLY_CLAUSES;
    const STRUCT = ["-state: Done", "-priority: low", "-assignee: empty", "created: >2026-01-01", "-reporter: me", "updated: <2027-01-01", "-state: Canceled", "-priority: urgent"];
    const struct = (n: number) => Array.from({ length: n }, (_, i) => STRUCT[i % STRUCT.length]).join(" ");
    const labels = ["-label: Bug", "-label: Feature", "-label: Docs"].slice(0, c).join(" ");
    const words = ["-cache", "-sync", "-login"].slice(0, c).join(" ");
    const mixed = ["-label: Bug", "-cache", "-label: Feature"].slice(0, c).join(" ");
    const anyOf = `(${["label: Bug", "label: Feature", "label: Docs"].slice(0, c).join(" or ")})`;
    const shapes = [
      labels,
      `${labels} ${struct(QUERY_MAX_TERMS - c)}`,
      `${labels} imp* ${struct(QUERY_MAX_TERMS - c - 1)}`,
      `${labels} imp* support ${struct(QUERY_MAX_TERMS - c - 2)}`,
      `${words} ${struct(QUERY_MAX_TERMS - c)}`,
      `${words} imp* ${struct(QUERY_MAX_TERMS - c - 1)}`,
      `${mixed} ${struct(QUERY_MAX_TERMS - c)}`,
      `${anyOf} ${struct(QUERY_MAX_TERMS - c)}`,
      `-label: empty ${labels.split(" -label")[0]} ${struct(QUERY_MAX_TERMS - 2)}`,
      Array.from({ length: QUERY_MAX_TERMS }, (_, i) => `WEB-${i + 1}`).join(" "),
      `imp* ${Array.from({ length: QUERY_MAX_TERMS - 1 }, (_, i) => `WEB-${i + 1}`).join(" ")}`,
    ];
    for (const q of shapes) {
      const parsed = parseQuery(q);
      expect(parsed.ok, q).toBe(true);
      if (parsed.ok) expect(costlyClauses(parsed.ast), q).toBeLessThanOrEqual(c);
      const { times, page } = await timeSearch(q);
      expectUnderLine(times, `at the caps "${q.length > 70 ? `${q.slice(0, 70)}…` : q}" (${page.issues.length} on the page)`, HARD_LIMIT_MS);
    }
  });
});
