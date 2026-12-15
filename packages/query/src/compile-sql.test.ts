import { describe, expect, it } from "vitest";
import { COST_PIECES, PIECES, randomQueries } from "../test/random-query";
import { compileFacetSql, compileToSql, costlyClauses, hasFreeText, SEARCH_MAX_OFFSET, SEARCH_PAGE_SIZE, searchPaging, worstCaseCost } from "./compile-sql";
import { parseQuery } from "./parse";
import { memberNameIndex, resolveQuery, type ResolveContext, type ResolvedQuery } from "./resolve";

// The SQL shape and its parameters. Task 3.4's fts.test.ts (apps/worker) runs these statements against a real
// FTS5 table in workerd; Task 3.5 checks that they return the same issues as the client predicate.

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const VISIBLE = ["p-web", "p-api"];

const ctx: ResolveContext = {
  me: "u-me",
  now: NOW,
  projectsByKey: new Map([["WEB", "p-web"], ["API", "p-api"]]),
  membersByName: memberNameIndex([{ id: "u-me", name: "Me Myself" }, { id: "u-bo", name: "Bo" }]),
  statesByName: new Map([["open", ["s-open"]], ["in progress", ["s-progress"]], ["done", ["s-done-web", "s-done-api"]]]),
  labelsByName: new Map([["wontfix", "l-wontfix"], ["bug", "l-bug"]]),
};
const resolve = (q: string): ResolvedQuery => {
  const r = parseQuery(q);
  if (!r.ok) throw new Error(`${q}: ${r.error.message}`);
  return resolveQuery(r.ast, ctx);
};
const opts = { projectIds: VISIBLE, includeArchived: false, limit: 50 };
const sqlOf = (q: string, o: Partial<Parameters<typeof compileToSql>[1]> = {}) => compileToSql(resolve(q), { ...opts, ...o });
/** The WHERE clauses after the three fixed ones (visible projects, not deleted, not archived). */
const where = (q: string) => {
  const { sql } = sqlOf(q);
  const body = sql.slice(sql.indexOf("WHERE ") + 6, sql.indexOf("\nORDER BY"));
  return body.split("\n  AND ").slice(3);
};

/** mulberry32: a small seeded PRNG, as in test/random-query.ts. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("compileToSql", () => {
  it("archivedOnly keeps archived issues and archived projects' issues, as one plain clause (Task 3.7)", () => {
    const only = sqlOf("state: Open", { includeArchived: true, archivedOnly: { archivedProjectIds: ["p-api"] } });
    expect(only.sql).toContain("(i.archived_at IS NOT NULL OR i.project_id IN (?))");
    expect(only.sql).not.toContain("i.archived_at IS NULL");
    expect(only.params).toContain("p-api");
    expect(sqlOf("state: Open", { includeArchived: true, archivedOnly: { archivedProjectIds: [] } }).sql).toContain("i.archived_at IS NOT NULL");
    // The default is unchanged.
    expect(sqlOf("state: Open", { includeArchived: true }).sql).not.toContain("archived_at");
  });

  it("the spec's example compiles to the spec's SQL shape", () => {
    const q = 'project: WEB assignee: me state: Open, "In Progress" label: -wontfix updated: >now-7d login bug';
    const { sql, params } = sqlOf(q);
    // The join is pinned FTS5-first with CROSS JOIN (Task 3.6): SQLite otherwise reorders it once many negated
    // terms sit beside a ranked one and runs the MATCH per issue (78-99 ms measured on 5,000 issues, 7-9 ms pinned).
    expect(sql).toBe(
      [
        "SELECT i.* FROM issues_fts f",
        "CROSS JOIN issues i ON i.rowid = f.rowid",
        "WHERE i.project_id IN (?, ?)",
        "  AND i.deleted_at IS NULL",
        "  AND i.archived_at IS NULL",
        "  AND i.project_id = ?",
        "  AND i.assignee_id = ?",
        "  AND i.state_id IN (?, ?)",
        "  AND i.id NOT IN (SELECT issue_id FROM issue_labels WHERE label_id = ?)",
        "  AND i.updated_at >= ?",
        "  AND f.issues_fts MATCH ?",
        "ORDER BY f.rank, i.id",
        "LIMIT 50",
      ].join("\n"),
    );
    // `>now-7d` is strictly after now-7d: the resolver's half-open range starts 1 ms later (no arithmetic in SQL).
    expect(params).toEqual([...VISIBLE, "p-web", "u-me", "s-open", "s-progress", "l-wontfix", NOW - 7 * DAY + 1, '"login" "bug"']);
  });

  it("includeArchived drops the archived clause; deleted issues are always left out", () => {
    const { sql } = sqlOf("state: open", { includeArchived: true });
    expect(sql).toContain("i.deleted_at IS NULL");
    expect(sql).not.toContain("archived_at");
  });

  it("user text never appears in sql", () => {
    const rnd = prng(34);
    const ALPHABET = 'abcXYZ019 "*^:()-,.!?éø_%\'\\;NEAR AND OR NOT';
    const word = (min: number, max: number) => {
      let s = "";
      const n = min + Math.floor(rnd() * (max - min + 1));
      for (let i = 0; i < n; i++) s += ALPHABET[Math.floor(rnd() * ALPHABET.length)];
      return s;
    };
    let compiled = 0;
    for (let i = 0; i < 200; i++) {
      // A random string, used as free text and as each kind of field value.
      const s = `q${word(8, 24)}z`;
      const quoted = s.replace(/["\\]/g, (c) => `\\${c}`);
      for (const text of [s, `"${quoted}"`, `label: "${quoted}" ${s}`, `assignee: "${quoted}" -"${quoted}"`, `(state: "${quoted}" or ${s}*)`]) {
        const r = parseQuery(text);
        if (!r.ok) continue;
        const q = resolveQuery(r.ast, ctx);
        const out = [compileToSql(q, opts), compileFacetSql(q, "label", opts)];
        for (const { sql } of out) {
          expect(sql).not.toContain(s);
          // Every piece of user text longer than a keyword: none of it is in the SQL either.
          for (const piece of s.split(/[\s"]+/)) if (piece.length >= 6) expect(sql, piece).not.toContain(piece);
        }
        compiled++;
      }
    }
    expect(compiled).toBeGreaterThan(400);
  });

  it("free-text terms become double-quoted FTS5 phrases", () => {
    const match = (q: string) => sqlOf(q).params.at(-1);
    expect(match("login bug")).toBe('"login" "bug"');
    expect(match("Café-Login")).toBe('"cafe login"'); // one phrase: adjacency
    expect(match("foo-bar")).toBe('"foo bar"');
    expect(match('"foo bar"')).toBe('"foo bar"');
    expect(match("cach*")).toBe('"cach" *'); // the * outside the quotes
    expect(match("integration-cach*")).toBe('"integration cach" *');
    expect(match('NEAR(a b) x^y "c:d" col:x')).toBe('"near" "a" "b" "x y" "c d" "col x"');
  });

  it("!!! is dropped and foo-bar is one phrase", () => {
    // `!!!` tokenizes to nothing: no FTS5 join, no MATCH.
    expect(sqlOf("!!!").sql).not.toContain("issues_fts");
    expect(sqlOf("!!! foo-bar").params.at(-1)).toBe('"foo bar"');
    // A text node with no terms left is true, so `-!!!` matches nothing.
    expect(where("-!!!")).toEqual(["0"]);
    expect(hasFreeText(resolve("!!!"))).toBe(false);
    expect(hasFreeText(resolve("state: open -foo"))).toBe(true);
  });

  it("label: compiles to an IN subquery on the label", () => {
    const has = "i.id IN (SELECT issue_id FROM issue_labels WHERE label_id = ?)";
    const hasNot = "i.id NOT IN (SELECT issue_id FROM issue_labels WHERE label_id = ?)";
    expect(where("label: bug")).toEqual([has]);
    expect(where("label: -bug")).toEqual([hasNot]);
    expect(where("label: bug, wontfix")).toEqual(["i.id IN (SELECT issue_id FROM issue_labels WHERE label_id IN (?, ?))"]);
    const none = "NOT EXISTS (SELECT 1 FROM issue_labels WHERE issue_id = i.id)";
    expect(where("label: empty")).toEqual([none]);
    expect(where("label: bug, empty")).toEqual([`(${has} OR ${none})`]);
    expect(where("label: -bug, empty")).toEqual([`(${hasNot} AND EXISTS (SELECT 1 FROM issue_labels WHERE issue_id = i.id))`]);
    // An unknown label matches nothing; its negation everything.
    expect(where("label: nosuch")).toEqual(["0"]);
    expect(where("label: -nosuch")).toEqual([]);
    // Never the per-candidate EXISTS for a label id: 1.2 ms per clause over 5,000 issues (Task 3.6).
    expect(sqlOf("label: bug -label: wontfix").sql).not.toMatch(/WHERE issue_id = i\.id AND label_id/);
  });

  it("negation never meets a NULL: assignee is guarded", () => {
    expect(where("assignee: me")).toEqual(["i.assignee_id = ?"]);
    expect(where("-assignee: me")).toEqual(["(i.assignee_id IS NULL OR i.assignee_id <> ?)"]);
    expect(where("assignee: me, empty")).toEqual(["(i.assignee_id = ? OR i.assignee_id IS NULL)"]);
    expect(where("-assignee: me, empty")).toEqual(["(i.assignee_id IS NOT NULL AND i.assignee_id <> ?)"]);
    expect(where("assignee: empty")).toEqual(["i.assignee_id IS NULL"]);
    expect(where("-assignee: empty")).toEqual(["i.assignee_id IS NOT NULL"]);
    expect(where("assignee: nobody")).toEqual(["0"]);
    expect(where("-assignee: nobody")).toEqual([]);
  });

  it("not is pushed down to the leaves; and, or and empty lists fold", () => {
    expect(where("-(state: open or priority: high)")).toEqual(["(i.state_id <> ? AND i.priority <> ?)"]);
    expect(where("-(state: open priority: high)")).toEqual(["(i.state_id <> ? OR i.priority <> ?)"]);
    expect(where("state: done or reporter: me")).toEqual(["(i.state_id IN (?, ?) OR i.creator_id = ?)"]);
    expect(where("priority: none, urgent")).toEqual(["i.priority IN (?, ?)"]);
    expect(where("-priority: none, urgent")).toEqual(["i.priority NOT IN (?, ?)"]);
    expect(where("project: nosuch or state: open")).toEqual(["i.state_id = ?"]);
    expect(where("")).toEqual([]);
  });

  it("dates are half-open ranges with open ends left out", () => {
    const day = Date.UTC(2026, 0, 1);
    expect(where("created: 2026-01-01")).toEqual(["(i.created_at >= ? AND i.created_at < ?)"]);
    expect(sqlOf("created: 2026-01-01").params.slice(2)).toEqual([day, day + DAY]);
    expect(where("created: <2026-01-01")).toEqual(["i.created_at < ?"]);
    expect(where("-created: <2026-01-01")).toEqual(["i.created_at >= ?"]);
    expect(where("-updated: 2026-01-01, 2026-01-03")).toEqual([
      "((i.updated_at < ? OR i.updated_at >= ?) AND (i.updated_at < ? OR i.updated_at >= ?))",
    ]);
    expect(where("created: 2026-02-01..2026-01-01")).toEqual(["0"]); // reversed: no range
  });

  it("an issue key matches by text or by project and number digits, as text", () => {
    expect(where("state: open WEB-12")).toEqual([
      "i.state_id = ?",
      "(i.rowid IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?) OR (i.project_id = ? AND CAST(i.number AS TEXT) = ?))",
    ]);
    expect(sqlOf("WEB-012").params.slice(2)).toEqual(['"web 012"', "p-web", "012"]);
    expect(sqlOf("web-12*").params.slice(2)).toEqual(['"web 12" *', "p-web", "12%"]);
    expect(where("web-12*")[0]).toContain("CAST(i.number AS TEXT) LIKE ?");
    expect(where("-WEB-12")).toEqual([
      "(i.rowid NOT IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?) AND (i.project_id <> ? OR i.number IS NULL OR CAST(i.number AS TEXT) <> ?))",
    ]);
    // A key term beside plain terms: the plain ones rank through the join.
    const { sql, params } = sqlOf("crash WEB-12");
    expect(sql).toContain("FROM issues_fts f\nCROSS JOIN issues i ON i.rowid = f.rowid");
    expect(params).toEqual([...VISIBLE, '"web 12"', "p-web", "12", '"crash"']);
  });

  it("free text under not or or uses an IN subquery, without the join", () => {
    expect(where("-cache")).toEqual(["i.rowid NOT IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?)"]);
    expect(where("cache or state: open")).toEqual(["(i.rowid IN (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?) OR i.state_id = ?)"]);
    expect(sqlOf("-cache").sql).not.toContain("JOIN");
  });

  it("free-text pages are ordered by rank with an offset, capped at 10 pages", () => {
    expect(SEARCH_MAX_OFFSET).toBe(450);
    const page = sqlOf("login", { offset: 100 });
    expect(page.sql).toMatch(/ORDER BY f\.rank, i\.id\nLIMIT 50 OFFSET 100$/);
    expect(sqlOf("login", { offset: SEARCH_MAX_OFFSET }).sql).toMatch(/LIMIT 50 OFFSET 450$/);
    expect(() => sqlOf("login", { offset: SEARCH_MAX_OFFSET + 1 })).toThrow(RangeError);
    expect(() => sqlOf("login", { offset: -1 })).toThrow(RangeError);
    expect(() => sqlOf("login", { offset: 1.5 })).toThrow(RangeError);
    // No keyset with free text: bm25 moves as documents change.
    expect(() => sqlOf("login", { after: { updatedAt: 1, id: "x" } })).toThrow(RangeError);
    // Free text without a join (only under not, or only a key) still pages by offset.
    expect(sqlOf("-login", { offset: 50 }).sql).toMatch(/ORDER BY i\.updated_at DESC, i\.id\nLIMIT 50 OFFSET 50$/);
  });

  it("structured-only queries page by keyset on updated_at", () => {
    const first = sqlOf("state: open");
    expect(first.sql).toMatch(/ORDER BY i\.updated_at DESC, i\.id\nLIMIT 50$/);
    const next = sqlOf("state: open", { after: { updatedAt: 42, id: "i-9" } });
    expect(next.sql).toContain("  AND (i.updated_at < ? OR (i.updated_at = ? AND i.id > ?))\nORDER BY");
    expect(next.params.slice(-3)).toEqual([42, 42, "i-9"]);
    expect(() => sqlOf("state: open", { offset: 50 })).toThrow(RangeError);
    expect(() => compileToSql(resolve("x"), { ...opts, projectIds: [] })).toThrow(RangeError);
    expect(() => compileToSql(resolve("x"), { ...opts, limit: 0 })).toThrow(RangeError);
  });

  it("searchPaging is the paging rule compileToSql applies", () => {
    expect(SEARCH_PAGE_SIZE).toBe(50);
    // Free text anywhere pages by offset, with or without the rank join; none pages by keyset.
    for (const q of ["login", "-login", "login or state: open", "WEB-12", "state: open login"]) {
      expect(searchPaging(resolve(q)), q).toBe("offset");
      expect(() => sqlOf(q, { offset: 50 }), q).not.toThrow();
      expect(() => sqlOf(q, { after: { updatedAt: 1, id: "x" } }), q).toThrow(RangeError);
    }
    // A term with no tokens is no free text.
    for (const q of ["", "state: open", "-label: bug", "!!!", "state: open !!!"]) {
      expect(searchPaging(resolve(q)), q).toBe("keyset");
      expect(() => sqlOf(q, { after: { updatedAt: 1, id: "x" } }), q).not.toThrow();
      expect(() => sqlOf(q, { offset: 50 }), q).toThrow(RangeError);
    }
  });

  it("withRank selects the bm25 rank of a ranked query only", () => {
    expect(sqlOf("login", { withRank: true }).sql).toMatch(/^SELECT i\.\*, f\.rank AS search_rank FROM issues_fts f\n/);
    expect(sqlOf("login").sql).toMatch(/^SELECT i\.\* FROM issues_fts f\n/);
    // No join, no rank: the column is left out.
    expect(sqlOf("-login", { withRank: true }).sql).toMatch(/^SELECT i\.\* FROM issues i\n/);
    expect(sqlOf("state: open", { withRank: true }).sql).toMatch(/^SELECT i\.\* FROM issues i\n/);
    expect(sqlOf("login", { withRank: true }).params).toEqual(sqlOf("login").params);
  });
});

describe("costlyClauses and worstCaseCost", () => {
  const cost = (q: string) => costlyClauses(resolve(q));
  const ast = (q: string) => {
    const r = parseQuery(q);
    if (!r.ok) throw new Error(q);
    return r.ast;
  };

  it("count the per-candidate subqueries the compiled SQL evaluates", () => {
    // Columns and the ranked join cost nothing.
    expect(cost("")).toBe(0);
    expect(cost("state: open priority: high assignee: me updated: >now-7d login bug")).toBe(0);
    // A label value list is one, `empty` is one more.
    expect(cost("label: bug")).toBe(1);
    expect(cost("-label: bug, wontfix")).toBe(1);
    expect(cost("label: empty")).toBe(1);
    expect(cost("label: bug, empty")).toBe(2);
    expect(cost("-label: bug, empty")).toBe(2);
    // A free-text group under not or or is one FTS5 lookup.
    expect(cost("-cache")).toBe(1);
    expect(cost("-(cache sync)")).toBe(1);
    expect(cost("-cache -sync")).toBe(2);
    expect(cost("cache or state: open")).toBe(1);
    expect(cost("cache or sync")).toBe(2);
    // A key term is its own lookup wherever it is, beside the ranked join too.
    expect(cost("WEB-12")).toBe(1);
    expect(cost("web-1*")).toBe(1);
    expect(cost("crash WEB-12")).toBe(1);
    expect(cost("WEB-1* WEB-1*")).toBe(2);
    expect(cost("-(cache WEB-12)")).toBe(2);
    // What resolves to nothing compiles to nothing.
    expect(cost("label: nosuch")).toBe(0);
    expect(cost("NOPE-12")).toBe(0); // plain text: it ranks through the join
  });

  it("worstCaseCost counts as if every label and project key existed", () => {
    expect(worstCaseCost(ast("label: nosuch"))).toBe(1);
    expect(worstCaseCost(ast("label: a, empty -label: b"))).toBe(3);
    expect(worstCaseCost(ast("NOPE-12 crash"))).toBe(1);
    expect(worstCaseCost(ast("WEB-1* WEB-1* -(x API-2)"))).toBe(4);
    expect(worstCaseCost(ast("state: nosuch assignee: nobody login"))).toBe(0);
    for (const q of ["label: bug, empty", "-cache WEB-12", "crash"]) expect(worstCaseCost(ast(q)), q).toBe(cost(q));
  });

  it("equals the subqueries in the compiled statement, over random queries with labels and keys", () => {
    // The default pieces plus COST_PIECES (label lists, empty, negation; exact and prefix keys alone and under
    // not/or), resolved against `ctx`, where the labels bug and wontfix and the projects WEB and API exist, so every
    // label value and key term compiles to its subquery.
    const has = (q: ResolvedQuery, kind: "label" | "key"): boolean => {
      switch (q.kind) {
        case "and":
        case "or":
          return q.children.some((c) => has(c, kind));
        case "not":
          return has(q.child, kind);
        case "label":
          return kind === "label" && (q.ids.length > 0 || q.none);
        case "text":
          return kind === "key" && q.terms.some((t) => t.key !== undefined);
        default:
          return false;
      }
    };
    const pieces = [...PIECES, ...COST_PIECES];
    let checked = 0;
    let labels = 0;
    let keys = 0;
    let both = 0;
    let costly = 0;
    for (const q of [...randomQueries(7, 4000, " ", pieces), ...randomQueries(8, 2000, "", pieces)]) {
      const r = parseQuery(q);
      if (!r.ok) continue;
      const resolved = resolveQuery(r.ast, ctx);
      const { sql } = compileToSql(resolved, { ...opts, includeArchived: true, ...(searchPaging(resolved) === "offset" ? { offset: 0 } : {}) });
      const subqueries = (sql.match(/\(SELECT /g) ?? []).length;
      expect(costlyClauses(resolved), q).toBe(subqueries);
      checked++;
      const l = has(resolved, "label");
      const k = has(resolved, "key");
      if (l) labels++;
      if (k) keys++;
      if (l && k) both++;
      if (subqueries > 0) costly++;
    }
    // Measured (Task 3.6 fix round 3): 3,058 queries, 44.1 % with a label clause, 43.9 % with a key term, 25.6 % with
    // both, 68.4 % with any subquery.
    expect(checked).toBeGreaterThanOrEqual(2000);
    expect(labels / checked).toBeGreaterThan(0.25);
    expect(keys / checked).toBeGreaterThan(0.25);
    expect(both / checked).toBeGreaterThan(0.05);
    expect(costly / checked).toBeGreaterThan(0.5);
  });

  it("a structured clause that folds to a constant hides no costly clause from worstCaseCost (final review C-I1)", () => {
    // The review's probes: an unknown state, project or member, or a reversed relative range, folded the group's label
    // and text lookups out of the old worst case.
    const labels10 = Array.from({ length: 10 }, (_, i) => `-label: l${i}`).join(" ");
    const labelled = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`l${i}`, `id-l${i}`]));
    const wide: ResolveContext = { ...ctx, labelsByName: new Map(Object.entries(labelled(10))) };
    for (const [q, real] of [
      [`(project: WEB ${labels10}) or imp`, 11],
      [`-(state: Open ${labels10})`, 10],
      ["(assignee: bo label: l0 label: l1 label: l2 label: l3 label: l4) or (state: open label: l5 label: l6 label: l7 label: l8)", 9],
      ["(created: now-30d..now-1m label: l0 label: l1 label: l2) or x", 4],
    ] as const) {
      const r = parseQuery(q);
      if (!r.ok) throw new Error(q);
      const resolved = resolveQuery(r.ast, { ...wide, statesByName: new Map([["open", ["s-open"]]]), now: Date.UTC(2026, 2, 5) });
      expect(costlyClauses(resolved), q).toBe(real);
      expect(worstCaseCost(r.ast), q).toBeGreaterThanOrEqual(real);
    }
  });

  it("is an upper bound of the resolved count, over random queries with structured clauses that may fold", () => {
    // Pieces that resolve to nothing in some contexts (an unknown state, project, member or priority; a relative range
    // that is empty at some times), beside the costly pieces and the operators that fold them.
    const FOLDING = ["state: Todo", "state: open", "project: WEB", "project: NOPE", "assignee: bo", "reporter: nobody", "priority: bogus",
      "created: now-30d..now-1m", "updated: now-1m..now-30d", "-state: done", "(", ")", "or", "-"];
    const pieces = [...PIECES, ...COST_PIECES, ...FOLDING];
    const contexts: ResolveContext[] = [
      ctx,
      { ...ctx, now: Date.UTC(2026, 2, 5) },
      { ...ctx, now: 0, statesByName: new Map(), membersByName: new Map(), projectsByKey: new Map() },
      { ...ctx, labelsByName: new Map(), statesByName: new Map([["todo", ["s-todo"]]]) },
    ];
    let checked = 0;
    let folded = 0;
    for (const q of [...randomQueries(21, 3000, " ", pieces), ...randomQueries(22, 1500, "", pieces)]) {
      const r = parseQuery(q);
      if (!r.ok) continue;
      const worst = worstCaseCost(r.ast);
      for (const c of contexts) {
        const real = costlyClauses(resolveQuery(r.ast, c));
        expect(real, `${q} (now ${c.now})`).toBeLessThanOrEqual(worst);
        if (real < worst) folded++;
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(4000);
    expect(folded).toBeGreaterThan(100); // the contexts do fold clauses away: the bound is tested, not idle
  });
});

describe("compileFacetSql", () => {
  it("groups the same WHERE by the field, with a none bucket", () => {
    const q = resolve("state: open login");
    const base = compileToSql(q, opts);
    const state = compileFacetSql(q, "state", opts);
    expect(state.sql).toBe(
      [
        "SELECT i.state_id AS value, COUNT(*) AS count FROM issues_fts f",
        "CROSS JOIN issues i ON i.rowid = f.rowid",
        "WHERE i.project_id IN (?, ?)",
        "  AND i.deleted_at IS NULL",
        "  AND i.archived_at IS NULL",
        "  AND i.state_id = ?",
        "  AND f.issues_fts MATCH ?",
        "GROUP BY +i.state_id",
      ].join("\n"),
    );
    expect(state.params).toEqual(base.params);
    expect(compileFacetSql(q, "assignee", opts).sql).toMatch(/^SELECT i\.assignee_id AS value[\s\S]*GROUP BY \+i\.assignee_id$/);
    expect(compileFacetSql(q, "priority", opts).sql).toMatch(/GROUP BY \+i\.priority$/);
    const label = compileFacetSql(resolve("state: open"), "label", { ...opts, includeArchived: true });
    expect(label.sql).toBe(
      [
        "SELECT il.label_id AS value, COUNT(*) AS count FROM issues i",
        "LEFT JOIN issue_labels il ON il.issue_id = i.id",
        "WHERE i.project_id IN (?, ?)",
        "  AND i.deleted_at IS NULL",
        "  AND i.state_id = ?",
        "GROUP BY +il.label_id",
      ].join("\n"),
    );
  });
});
