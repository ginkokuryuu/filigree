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
import { parseQuery, queryTerms, worstCaseCost, type FacetField } from "@filigree/query";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import {
  facetsHost,
  searchHost,
  SERVER_SEARCH_MAX_COSTLY_CLAUSES,
  SERVER_SEARCH_MAX_TERMS,
  SERVER_SEARCH_MIN_PREFIX,
  type HostCursor,
  type HostSearchPage,
} from "../src/workspace/search";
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
  expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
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
    const n = await matches("repo*");
    expect(n).toBeGreaterThan(ISSUES * 0.15);
    expect(n).toBeLessThan(ISSUES * 0.25);
    for (const offset of [0, 450]) {
      const { times, page } = await timeSearch("repo*", { kind: "offset", offset });
      expect(page.ranks).not.toBeNull();
      expect(page.issues).toHaveLength(50);
      expectUnderLine(times, `free text "repo*" at offset ${offset} (bm25 over ${n} matches)`);
    }
    const support = await timeSearch("support");
    expectUnderLine(support.times, `free text "support" (bm25 over ${await matches("support")} matches)`);
    const unranked = await timeSearch("-repo*");
    expect(unranked.page.ranks).toBeNull();
    expectUnderLine(unranked.times, `free text "-repo*" (no rank, ${await matches("-repo*")} matches)`);
  });

  it("facets stay under 7 ms CPU (the label facet of every issue under 10 ms)", async () => {
    for (const [q, field, lineMs] of [
      // Controller ruling (Task 3.6, task-3.6-report.md "Quiet re-measure"): at 5,000 issues this case measured
      // 7-9 ms, so it is held to the 10 ms hard limit rather than the 7 ms design line. Task 3.7 counts live
      // facets on the client, so the server facets path serves only "Include archived" and MCP.
      ["", "label", HARD_LIMIT_MS],
      ["", "assignee", DESIGN_LINE_MS],
      ["repo*", "assignee", DESIGN_LINE_MS],
      ["-label: empty", "state", DESIGN_LINE_MS],
    ] as const) {
      expectUnderLine(await timeFacets(q, field), `facets ${field} of "${q}"`, lineMs);
    }
  });

});

// The worst queries at both caps (SERVER_SEARCH_MAX_TERMS, SERVER_SEARCH_MAX_COSTLY_CLAUSES), one test each, so each
// shape gets its own retries as every other timing case does. Controller rulings (Task 3.6, fix rounds 1 and 2): at
// both caps a server search is held to the 10 ms hard limit, not the 7 ms design line. These shapes chose both caps:
// at 3 costly clauses "3 -label + 29 structured" measured 11 ms (8th of 9), so it is 2; at 32 terms, 2 costly
// clauses + 30 clauses every row passes measured 11-12 ms, at 16 terms 10-11 ms, at 12 a median of at most 10 ms
// and an 8th of 9 at 9-10 apart from isolated spikes, so server search takes 12. Every head costs exactly the cap
// (`worstCaseCost`); each is timed alone, with filler every row passes (so every filler clause runs on every row),
// with selective filler, and with a ranked term plus all-pass filler, to exactly the term cap.
function atCapShapes(): string[] {
  const c = SERVER_SEARCH_MAX_COSTLY_CLAUSES;
  const terms = SERVER_SEARCH_MAX_TERMS;
  const more = (n: number, xs: readonly string[]) => xs.slice(0, n).join(" ");
  const negLabels = ["-label: Bug", "-label: Feature", "-label: Docs", "-label: Design"];
  // [head, its terms]
  const heads: [string, number][] = [
    [more(c, negLabels), c],
    [more(c, ["-cache", "-sync", "-login", "-router"]), c],
    [more(c, ["-label: Bug", "-cache", "-label: Feature", "-sync"]), c],
    [`(${["label: Bug", "label: Feature", "label: Docs", "label: Design"].slice(0, c).join(" or ")})`, c],
    [Array.from({ length: c }, () => "WEB-1*").join(" "), c],
    [`label: Bug, empty ${more(c - 2, negLabels.slice(1))}`.trim(), 2 + Math.max(0, c - 2)],
    [`-label: Bug, empty ${more(c - 2, negLabels.slice(1))}`.trim(), 2 + Math.max(0, c - 2)],
    [`label: empty ${more(c - 1, negLabels)}`, c],
    [`(WEB-1* or cache) ${more(c - 2, negLabels)}`.trim(), 2 + Math.max(0, c - 2)],
  ];
  const cycle = (xs: readonly string[], n: number) => Array.from({ length: n }, (_, i) => xs[i % xs.length]).join(" ");
  // Every seeded issue passes these: dates are all in 2026, and the owner (me) created and holds no issue.
  const allPass = (n: number) => cycle(["created: >2025-01-01", "-reporter: me", "updated: <2030-01-01", "-assignee: me", "created: <2030-01-01", "updated: >2025-01-01"], n);
  const selective = (n: number) => cycle(["-state: Done", "-priority: low", "-assignee: empty", "created: >2026-01-01", "-reporter: me", "updated: <2027-01-01", "-state: Canceled", "-priority: urgent"], n);
  return heads.flatMap(([head, headTerms]) => [
    head,
    `${head} ${allPass(terms - headTerms)}`,
    `${head} ${selective(terms - headTerms)}`,
    `${head} repo* ${allPass(terms - headTerms - 1)}`,
  ]);
}

describe("search RPC CPU at both caps", { retry: 2, timeout: 60_000 }, () => {
  for (const q of atCapShapes()) {
    it(`stays under 10 ms: ${q}`, async () => {
      const parsed = parseQuery(q);
      expect(parsed.ok, q).toBe(true);
      if (parsed.ok) {
        expect(queryTerms(parsed.ast), q).toBeLessThanOrEqual(SERVER_SEARCH_MAX_TERMS);
        expect(worstCaseCost(parsed.ast), q).toBe(SERVER_SEARCH_MAX_COSTLY_CLAUSES);
      }
      const { times, page } = await timeSearch(q);
      expectUnderLine(times, `at the caps "${q.length > 90 ? `${q.slice(0, 90)}…` : q}" (${page.issues.length} on the page)`, HARD_LIMIT_MS);
    });
  }
});

// Final review C-I2: server search refuses a prefix shorter than SERVER_SEARCH_MIN_PREFIX (4) before `*`, since FTS5 merges
// the doclists of every token a prefix starts (no prefix index): at 5,000 issues `a*` measured several times the at-cap
// worst, and the commonest 3-letter stems 8-10 ms (`con*`, `pro*`). These time the 4-letter stems that start the most
// issues' tokens in the seed's vocabulary, alone (bm25 ranks every
// match), all 12 at the term cap, 2 of them negated (the costly-clause cap) beside 10 more, and one beside all-pass filler.
// Held to the 10 ms limit like the other at-cap shapes; the report gives each against the 7 ms design line.
function commonStems(n: number): string[] {
  const issuesOf = new Map<string, number>();
  for (const issue of seed.issues) {
    const stems = new Set<string>();
    for (const token of `${issue.title} ${issue.description}`.toLowerCase().split(/[^a-z0-9]+/)) {
      if (token.length >= SERVER_SEARCH_MIN_PREFIX) stems.add(token.slice(0, SERVER_SEARCH_MIN_PREFIX));
    }
    for (const s of stems) issuesOf.set(s, (issuesOf.get(s) ?? 0) + 1);
  }
  return [...issuesOf].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map(([s]) => s);
}

describe("search RPC CPU with prefixes at SERVER_SEARCH_MIN_PREFIX (final review C-I2)", { retry: 2, timeout: 60_000 }, () => {
  const stems = commonStems(SERVER_SEARCH_MAX_TERMS);
  const filler = ["created: >2025-01-01", "-reporter: me", "updated: <2030-01-01", "-assignee: me", "created: <2030-01-01", "updated: >2025-01-01"];
  const shapes = [
    ...stems.slice(0, 5).map((s) => `${s}*`),
    stems.map((s) => `${s}*`).join(" "),
    [...stems.slice(0, SERVER_SEARCH_MAX_COSTLY_CLAUSES).map((s) => `-${s}*`), ...stems.slice(SERVER_SEARCH_MAX_COSTLY_CLAUSES).map((s) => `${s}*`)].join(" "),
    `${stems[0]}* ${Array.from({ length: SERVER_SEARCH_MAX_TERMS - 1 }, (_, i) => filler[i % filler.length]).join(" ")}`,
  ];
  for (const q of shapes) {
    it(`stays under 10 ms: ${q}`, async () => {
      const parsed = parseQuery(q);
      expect(parsed.ok, q).toBe(true);
      if (parsed.ok) {
        expect(queryTerms(parsed.ast), q).toBeLessThanOrEqual(SERVER_SEARCH_MAX_TERMS);
        expect(worstCaseCost(parsed.ast), q).toBeLessThanOrEqual(SERVER_SEARCH_MAX_COSTLY_CLAUSES);
      }
      const { times, page } = await timeSearch(q);
      expectUnderLine(times, `${SERVER_SEARCH_MIN_PREFIX}-letter prefixes "${q.length > 90 ? `${q.slice(0, 90)}…` : q}" (${await matches(q)} matches, ${page.issues.length} on the page)`, HARD_LIMIT_MS);
    });
  }
});
