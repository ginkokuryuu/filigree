import { generateWorkspace, mulberry32, PRESETS } from "@filigree/seed";
import { describe, expect, it } from "vitest";
import { compileToPredicate, type IssueTokens, type QueryIssue } from "./compile-client";
import { parseQuery } from "./parse";
import { memberNameIndex, resolveQuery, type ResolveContext, type ResolvedQuery } from "./resolve";
import { createTokenCache } from "./token-cache";
import { tokenize } from "./tokenize";

// The query package has no DOM or Node types; these are globals in every runtime it runs in.
declare const performance: { now(): number };
declare const console: { log(message: string): void };

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);

const ctx: ResolveContext = {
  me: "u-me",
  now: NOW,
  projectsByKey: new Map([["WEB", "p-web"], ["API", "p-api"]]),
  membersByName: memberNameIndex([{ id: "u-me", name: "Me Myself" }, { id: "u-bo", name: "Bo" }]),
  statesByName: new Map([["todo", ["s-web-todo", "s-api-todo"]], ["done", ["s-web-done"]]]),
  labelsByName: new Map([["bug", "l-bug"], ["ui", "l-ui"]]),
};
const resolve = (q: string, c: ResolveContext = ctx): ResolvedQuery => {
  const r = parseQuery(q);
  if (!r.ok) throw new Error(`${q}: ${r.error.message}`);
  return resolveQuery(r.ast, c);
};

const base: QueryIssue = {
  id: "i0", projectId: "p-web", number: 1, stateId: "s-web-todo", assigneeId: null, creatorId: "u-me", priority: 0,
  createdAt: NOW - 10 * DAY, updatedAt: NOW - 1 * DAY, title: "", description: "", deletedAt: null, archivedAt: null,
};
const issue = (over: Partial<QueryIssue>): QueryIssue => ({ ...base, ...over });

const ISSUES: { issue: QueryIssue; labels?: ReadonlySet<string> }[] = [
  { issue: issue({ id: "a", number: 12, title: "Café login crashes", description: "Steps: open the foo-bar menu.", assigneeId: "u-me", priority: 1 }), labels: new Set(["l-bug"]) },
  { issue: issue({ id: "b", number: 120, title: "Bar foo layout", description: "foo and bar, apart", stateId: "s-web-done", assigneeId: "u-bo", creatorId: "u-bo", priority: 3, createdAt: Date.UTC(2026, 0, 1, 8), updatedAt: NOW - 20 * DAY }), labels: new Set(["l-ui", "l-bug"]) },
  { issue: issue({ id: "c", projectId: "p-api", number: 12, title: "Rate limits", description: "logins per minute", stateId: "s-api-todo", priority: 2, createdAt: Date.UTC(2026, 0, 2, 8) }), labels: new Set() },
  { issue: issue({ id: "d", number: 3, title: "Ship WEB-12 fix", description: "", priority: 4 }) },
];

const cache = createTokenCache();
/** IDs of the fixture issues the query matches, in fixture order. */
const ids = (q: string | ResolvedQuery, opts: { includeArchived?: boolean } = {}, rows = ISSUES): string[] => {
  const pred = compileToPredicate(typeof q === "string" ? resolve(q) : q, { tokensOf: cache.tokensOf, ...opts });
  return rows.filter((r) => pred(r.issue, r.labels)).map((r) => r.issue.id);
};

describe("tokenize", () => {
  it('tokenize("Café-Login") === ["cafe","login"]', () => {
    expect(tokenize("Café-Login")).toEqual(["cafe", "login"]);
  });

  it("splits on everything but letters, numbers and private-use characters", () => {
    expect(tokenize("foo_bar.baz/qux'n 12:30 x²")).toEqual(["foo", "bar", "baz", "qux", "n", "12", "30", "x²"]); // No is a token character, not folded
    expect(tokenize("!!!   ---")).toEqual([]);
    expect(tokenize("x")).toEqual(["x"]); // Co is a token character
    expect(tokenize("a😀b")).toEqual(["a", "b"]); // So separates
  });

  it("folds case and diacritics with SQLite's table, not NFD", () => {
    expect(tokenize("ÉCOLE Ångström Ñandú")).toEqual(["ecole", "angstrom", "nandu"]);
    // Checked against SQLite 3.54.0: it keeps ø and ł (no diacritic entry), and keeps the Greek tonos and
    // Cyrillic й and ё, which NFD would strip; final sigma folds to σ.
    expect(tokenize("Søren Łódź")).toEqual(["søren", "łodz"]);
    expect(tokenize("Ώρα ёлка й ΟΔΟΣ ς")).toEqual(["ώρα", "ёлка", "й", "οδοσ", "σ"]);
    // Characters the old Unicode tables do not list are token characters (U+1F970 is newer than them).
    expect(tokenize("a🥰b")).toEqual(["a🥰b"]);
    // A combining mark inside a token is dropped; one that starts a token is a separator.
    expect(tokenize("ét́e")).toEqual(["ete"]);
    expect(tokenize("́e")).toEqual(["e"]);
    // Greek and Cyrillic lowercase; only Deseret above the BMP.
    expect(tokenize("ΣΟΦΙΑ Москва")).toEqual(["σοφια", "москва"]);
    expect(tokenize("\u{10400}")).toEqual(["\u{10428}"]);
  });

  it("tokenizes a 200,000-character unspaced run without throwing", () => {
    const run = "É".repeat(200_000); // non-ASCII, so every codepoint is folded
    const tokens = tokenize(run);
    expect(tokens).toHaveLength(1);
    expect(tokens[0]).toBe("e".repeat(200_000));
  });
});

describe("compileToPredicate", () => {
  it("project, state, reporter", () => {
    expect(ids("project: WEB")).toEqual(["a", "b", "d"]);
    expect(ids("project: API, WEB")).toEqual(["a", "b", "c", "d"]);
    expect(ids("state: done")).toEqual(["b"]);
    expect(ids("state: todo")).toEqual(["a", "c", "d"]);
    expect(ids("reporter: bo")).toEqual(["b"]);
    expect(ids("reporter: me")).toEqual(["a", "c", "d"]);
  });

  it("assignee and label, with empty", () => {
    expect(ids("assignee: me")).toEqual(["a"]);
    expect(ids("assignee: empty")).toEqual(["c", "d"]);
    expect(ids("assignee: bo, empty")).toEqual(["b", "c", "d"]);
    expect(ids("label: bug")).toEqual(["a", "b"]);
    expect(ids("label: ui")).toEqual(["b"]);
    // No label set (undefined) and an empty set both mean "no labels".
    expect(ids("label: empty")).toEqual(["c", "d"]);
    expect(ids("label: ui, empty")).toEqual(["b", "c", "d"]);
  });

  it("priority, with empty as none", () => {
    expect(ids("priority: urgent")).toEqual(["a"]);
    expect(ids("priority: high, low")).toEqual(["c", "d"]);
    expect(ids("priority: empty")).toEqual([]);
    expect(ids("priority: none", {}, [{ issue: issue({ id: "z" }) }])).toEqual(["z"]);
  });

  it("dates are half-open ranges", () => {
    expect(ids("created: 2026-01-01")).toEqual(["b"]);
    expect(ids("created: 2026-01-01, 2026-01-02")).toEqual(["b", "c"]);
    expect(ids("updated: >now-7d")).toEqual(["a", "c", "d"]);
    expect(ids("updated: <now-7d")).toEqual(["b"]);
    const at = NOW - DAY; // exactly `from` matches, exactly `to` does not
    expect(ids({ kind: "date", field: "updated", ranges: [{ from: at, to: at + 1 }] })).toEqual(["a", "c", "d"]);
    expect(ids({ kind: "date", field: "updated", ranges: [{ from: at - 1, to: at }] })).toEqual([]);
  });

  it("an unknown name matches nothing, and its negation everything", () => {
    expect(ids("label: nosuch")).toEqual([]);
    expect(ids("-label: nosuch")).toEqual(["a", "b", "c", "d"]);
    expect(ids("assignee: nobody")).toEqual([]);
    expect(ids("-assignee: nobody")).toEqual(["a", "b", "c", "d"]);
    expect(ids("project: NOPE")).toEqual([]);
    expect(ids("-state: nosuch")).toEqual(["a", "b", "c", "d"]);
  });

  it("negation, and, or", () => {
    // A missing assignee or label counts as "not in the list" (two-valued, never SQL NULL).
    expect(ids("-assignee: me")).toEqual(["b", "c", "d"]);
    expect(ids("-label: bug")).toEqual(["c", "d"]);
    expect(ids("-assignee: empty")).toEqual(["a", "b"]);
    expect(ids("project: WEB -state: done")).toEqual(["a", "d"]);
    expect(ids("state: done or priority: urgent")).toEqual(["a", "b"]);
    expect(ids("-(state: done or priority: urgent)")).toEqual(["c", "d"]);
    expect(ids("")).toEqual(["a", "b", "c", "d"]);
    expect(ids({ kind: "or", children: [] })).toEqual([]);
  });

  it("free text: every term matches title or description tokens", () => {
    expect(ids("cafe")).toEqual(["a"]);
    expect(ids("CAFÉ crashes")).toEqual(["a"]);
    expect(ids("foo")).toEqual(["a", "b"]);
    expect(ids("login")).toEqual(["a"]); // "logins" is another token
    expect(ids("login*")).toEqual(["a", "c"]);
    expect(ids("cafe limits")).toEqual([]);
    expect(ids("-foo")).toEqual(["c", "d"]);
  });

  it("!!! is dropped", () => {
    expect(ids("!!!")).toEqual(["a", "b", "c", "d"]);
    expect(ids("cafe !!!")).toEqual(["a"]);
    expect(ids("* ...")).toEqual(["a", "b", "c", "d"]);
  });

  it("foo-bar needs adjacency", () => {
    expect(ids("foo-bar")).toEqual(["a"]); // b has foo and bar, but apart or in the wrong order
    expect(ids('"foo bar"')).toEqual(["a"]);
    expect(ids("bar-foo")).toEqual(["b"]); // the title of b
    expect(ids("menu-foo")).toEqual([]);
    expect(ids("foo-ba*")).toEqual(["a"]); // a prefix applies to the last token of a phrase
    // Adjacent within one column only: b's title ends in "layout", its description starts with "foo".
    expect(ids("layout-foo")).toEqual([]);
  });

  it("WEB-12 matches the issue WEB-12", () => {
    expect(ids("WEB-12")).toEqual(["a", "d"]); // a by key, d by its title text
    expect(ids("web-12")).toEqual(["a", "d"]);
    expect(ids("API-12")).toEqual(["c"]);
    expect(ids("WEB-12*")).toEqual(["a", "b", "d"]); // 12 and 120 by key prefix
    expect(ids("WEB-012")).toEqual([]); // key digits compare as text
    const pending = issue({ id: "p", number: null, title: "x" });
    expect(ids("WEB-12*", {}, [{ issue: pending }])).toEqual([]);
    expect(ids("-WEB-12*", {}, [{ issue: pending }])).toEqual(["p"]);
  });

  it("deleted issues never match", () => {
    const rows = [{ issue: issue({ id: "x", deletedAt: NOW, title: "cafe" }) }, { issue: issue({ id: "y", deletedAt: NOW, archivedAt: NOW }) }];
    expect(ids("", {}, rows)).toEqual([]);
    expect(ids("cafe", {}, rows)).toEqual([]);
    expect(ids("-cafe", {}, rows)).toEqual([]);
    expect(ids("", { includeArchived: true }, rows)).toEqual([]);
  });

  it("archived issues match only with includeArchived", () => {
    const rows = [{ issue: issue({ id: "x", archivedAt: NOW, title: "cafe" }) }, { issue: issue({ id: "y" }) }];
    expect(ids("", {}, rows)).toEqual(["y"]);
    expect(ids("-cafe", {}, rows)).toEqual(["y"]);
    expect(ids("", { includeArchived: true }, rows)).toEqual(["x", "y"]);
    expect(ids("cafe", { includeArchived: true }, rows)).toEqual(["x"]);
  });

  it("asks for tokens only when the query has free text", () => {
    let calls = 0;
    const tokensOf = (i: QueryIssue): IssueTokens => {
      calls++;
      return cache.tokensOf(i);
    };
    const pred = compileToPredicate(resolve("state: todo"), { tokensOf });
    for (const r of ISSUES) pred(r.issue, r.labels);
    expect(calls).toBe(0);
  });
});

describe("createTokenCache", () => {
  it("the token cache recomputes only on a text change", () => {
    const c = createTokenCache();
    const one = issue({ id: "t", title: "Alpha beta", description: "Gamma delta" });
    const first = c.tokensOf(one);
    expect(first.title).toEqual(["alpha", "beta"]);
    expect(first.description).toEqual(["gamma", "delta"]);
    expect([...first.all].sort()).toEqual(["alpha", "beta", "delta", "gamma"]);
    // Same text (a new object, another field changed): the cached tokens.
    expect(c.tokensOf({ ...one, priority: 2 })).toBe(first);
    // A new title: new tokens; the description's are kept.
    const second = c.tokensOf({ ...one, title: "Alpha epsilon" });
    expect(second).not.toBe(first);
    expect(second.title).toEqual(["alpha", "epsilon"]);
    expect(second.description).toBe(first.description);
    expect(second.all.has("beta")).toBe(false);
    // A new description: its tokens are recomputed, the title's kept.
    const third = c.tokensOf({ ...one, title: "Alpha epsilon", description: "Zeta" });
    expect(third.title).toBe(second.title);
    expect(third.description).toEqual(["zeta"]);
    expect(c.tokensOf({ ...one, title: "Alpha epsilon", description: "Zeta" })).toBe(third);
    // forget drops the entry: the next call computes afresh.
    c.forget("t");
    expect(c.tokensOf({ ...one, title: "Alpha epsilon", description: "Zeta" })).not.toBe(third);
  });

  it("warmTitle tokenizes the title alone; tokensOf then adds the description and keeps the title's tokens", () => {
    const c = createTokenCache();
    const one = issue({ id: "w", title: "Cache headers", description: "Missing on login" });
    c.warmTitle(one);
    c.warmTitle(one); // the same title again: nothing to do
    const full = c.tokensOf(one);
    expect(full.title).toEqual(["cache", "headers"]);
    expect(full.description).toEqual(["missing", "on", "login"]);
    expect(c.tokensOf(one)).toBe(full);
    // A warmed title over a full entry keeps the description's tokens.
    c.warmTitle({ id: "w", title: "Cache footers" });
    const next = c.tokensOf({ ...one, title: "Cache footers" });
    expect(next.description).toBe(full.description);
    expect(next.title).toEqual(["cache", "footers"]);
  });
});

describe("perf: 10,000 issues", () => {
  it("10,000-issue filter in < 8 ms", () => {
    const seed = generateWorkspace(PRESETS.perf);
    const rand = mulberry32(2026);
    const project = seed.projects[0]!;
    const issues: QueryIssue[] = seed.issues.map((r) => {
      // Stretch the seed's text to a drawn length of up to 2,000 characters (a short seed would hide the cost).
      const target = r.description.length + Math.floor(rand() * Math.max(0, 2000 - r.description.length + 1));
      let description = r.description;
      while (description.length < target) description += ` ${r.description}`;
      return {
        id: r.id, projectId: r.project_id, number: r.number, stateId: r.state_id, assigneeId: r.assignee_id,
        creatorId: r.creator_id, priority: r.priority as QueryIssue["priority"], createdAt: r.created_at,
        updatedAt: r.updated_at, title: r.title, description: description.slice(0, Math.max(target, r.description.length)),
        deletedAt: null, archivedAt: null,
      };
    });
    // One issue with a 100,000-character description.
    const long = issues[5000]!;
    let huge = long.description;
    while (huge.length < 100_000) huge += ` ${long.description}`;
    issues[5000] = { ...long, description: huge.slice(0, 100_000) };
    expect(issues).toHaveLength(10_000);

    const labelsOf = new Map<string, Set<string>>();
    for (const l of seed.issueLabels) {
      const s = labelsOf.get(l.issue_id) ?? new Set<string>();
      s.add(l.label_id);
      labelsOf.set(l.issue_id, s);
    }
    const states = new Map<string, string[]>();
    for (const s of seed.workflowStates) states.set(s.name.toLowerCase(), [...(states.get(s.name.toLowerCase()) ?? []), s.id]);
    const perfCtx: ResolveContext = {
      me: seed.members[0]!.user_id,
      now: Math.max(...seed.issues.map((i) => i.updated_at)),
      projectsByKey: new Map([[project.key, project.id]]),
      membersByName: memberNameIndex(seed.members.map((m) => ({ id: m.user_id, name: m.name }))),
      statesByName: states,
      labelsByName: new Map(seed.labels.map((l) => [l.name.toLowerCase(), l.id])),
    };
    // A phrase that occurs: two adjacent words of one issue's description.
    const words = issues[1234]!.description.split(/[ .]+/);
    const phrase = `${words[3]}-${words[4]}`;
    const QUERIES = [
      "cache",
      "cach*",
      phrase,
      `${phrase.slice(0, -1)}*`,
      "login error cache",
      "WEB-12*",
      "-cache",
      'state: Todo, "In Progress" assignee: me, empty -label: Bug priority: high, urgent updated: >now-30d',
      'state: Todo, "In Progress" -label: Bug priority: high, urgent, medium cach* error',
      "(label: Bug or label: Feature) -state: Done fix*",
    ];

    const cache = createTokenCache();
    const run = (q: ResolvedQuery): { ms: number; n: number } => {
      const pred = compileToPredicate(q, { tokensOf: cache.tokensOf });
      const t0 = performance.now();
      let n = 0;
      for (const i of issues) if (pred(i, labelsOf.get(i.id))) n++;
      return { ms: performance.now() - t0, n };
    };

    // Cold: the first run fills the token cache (reported, not asserted).
    const cold = run(resolveQuery({ kind: "text", terms: ["cache"] }, perfCtx));
    const lines = [`cold first run ("cache"): ${cold.ms.toFixed(1)} ms`];

    // Warm: 21 timed runs per query, after one untimed run. The assertion takes the best of the 21: other test
    // projects run at the same time (and on a shared CI runner), and load only ever adds time, so the fastest
    // run is the stable measure of the work itself. The median and p95 are reported alongside it.
    const RUNS = 21;
    const results: { text: string; n: number; best: number }[] = [];
    for (const text of QUERIES) {
      const q = resolve(text, perfCtx);
      run(q);
      const times: number[] = [];
      let n = 0;
      for (let k = 0; k < RUNS; k++) {
        const r = run(q);
        times.push(r.ms);
        n = r.n;
      }
      times.sort((x, y) => x - y);
      const [best, median, p95] = [times[0]!, times[(RUNS - 1) / 2]!, times[Math.ceil(0.95 * RUNS) - 1]!];
      results.push({ text, n, best });
      lines.push(`${JSON.stringify(text)}: ${n} matches, best ${best.toFixed(2)} ms, median ${median.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms`);
    }
    console.log(`client compiler perf (10,000 issues)\n  ${lines.join("\n  ")}`);
    for (const r of results) {
      expect(r.n, r.text).toBeGreaterThan(0);
      expect(r.best, r.text).toBeLessThan(8);
    }
  }, 60_000);
});
