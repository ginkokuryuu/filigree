import { describe, expect, it } from "vitest";
import { randomQueries } from "../test/random-query";
import type { Field, QueryNode, Value } from "./ast";
import { parseQuery, queryTerms, QUERY_MAX_LENGTH, QUERY_MAX_TERMS } from "./parse";

const t = (value: string): Value => ({ kind: "text", value });
const me: Value = { kind: "me" };
const field = (f: Field, values: Value[], op: ":" | ">" | "<" | ".." = ":"): QueryNode => ({
  kind: "field", field: f, op, values,
});
const not = (child: QueryNode): QueryNode => ({ kind: "not", child });
const text = (...terms: string[]): QueryNode => ({ kind: "text", terms });
const and = (...children: QueryNode[]): QueryNode => ({ kind: "and", children });
const or = (...children: QueryNode[]): QueryNode => ({ kind: "or", children });
const rel = (amount: number, unit: "h" | "d" | "w" | "m"): Value => ({ kind: "date", value: { base: "now", offset: { amount, unit } } });
const iso = (value: string): Value => ({ kind: "date", value });

const ok = (a: QueryNode) => ({ ok: true, ast: a });

describe("parseQuery", () => {
  it("parses the spec example", () => {
    expect(parseQuery('project: WEB assignee: me state: Open, "In Progress" label: -wontfix updated: >now-7d login bug')).toEqual(
      ok(and(
        field("project", [t("WEB")]),
        field("assignee", [me]),
        field("state", [t("Open"), t("In Progress")]),
        not(field("label", [t("wontfix")])),
        field("updated", [rel(-7, "d")], ">"),
        text("login", "bug"),
      )),
    );
  });

  it("-assignee: me is not", () => {
    expect(parseQuery("-assignee: me")).toEqual(ok(not(field("assignee", [me]))));
  });

  it("a or b and parentheses", () => {
    expect(parseQuery("a or b")).toEqual(ok(or(text("a"), text("b"))));
    expect(parseQuery("a b OR c")).toEqual(ok(or(text("a", "b"), text("c"))));
    expect(parseQuery("(state: Open or state: Done) bug")).toEqual(
      ok(and(or(field("state", [t("Open")]), field("state", [t("Done")])), text("bug"))),
    );
    expect(parseQuery("-(a b)")).toEqual(ok(not(text("a", "b"))));
    expect(parseQuery("(a)")).toEqual(ok(text("a")));
  });

  it("updated: range", () => {
    expect(parseQuery("updated: 2026-01-01..2026-02-01")).toEqual(
      ok(field("updated", [iso("2026-01-01"), iso("2026-02-01")], "..")),
    );
  });

  it("assignee: empty", () => {
    expect(parseQuery("assignee: empty")).toEqual(ok(field("assignee", [{ kind: "empty" }])));
  });

  it('unknown field "foo:" is free text', () => {
    expect(parseQuery("foo: bar")).toEqual(ok(text("foo:", "bar")));
    expect(parseQuery("foo:bar baz")).toEqual(ok(text("foo:bar", "baz")));
  });

  it("empty string gives and[]", () => {
    expect(parseQuery("")).toEqual(ok(and()));
    expect(parseQuery("   ")).toEqual(ok(and()));
  });

  it("reports unbalanced parenthesis with offset", () => {
    const r = parseQuery("(a or b");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.offset).toBe(7);
  });

  it("error messages name what is missing", () => {
    const err = (s: string) => {
      const r = parseQuery(s);
      if (r.ok) throw new Error(`expected an error for ${s}`);
      return r.error;
    };
    expect(err("state:")).toEqual({ message: "expected a value after state:", offset: 6 });
    expect(err("(a or b")).toEqual({ message: 'missing ")" for the "(" at 0', offset: 7 });
    expect(err("a b)")).toEqual({ message: '")" has no matching "("', offset: 3 });
    expect(err('login "bug')).toEqual({ message: "unterminated quote", offset: 6 });
  });

  it("case-insensitive State:, keywords and me", () => {
    expect(parseQuery("State:Open,Done")).toEqual(ok(field("state", [t("Open"), t("Done")])));
    expect(parseQuery("ASSIGNEE: ME")).toEqual(ok(field("assignee", [me])));
    expect(parseQuery("a AND b OR c")).toEqual(ok(or(text("a", "b"), text("c"))));
  });

  it('quoted "me" is text', () => {
    expect(parseQuery('assignee: "me"')).toEqual(ok(field("assignee", [t("me")])));
    expect(parseQuery('assignee: "empty"')).toEqual(ok(field("assignee", [t("empty")])));
  });

  it("stray commas are separators", () => {
    expect(parseQuery("a, b")).toEqual(ok(text("a", "b")));
    expect(parseQuery(",a")).toEqual(ok(text("a")));
    expect(parseQuery("a,")).toEqual(ok(text("a")));
    expect(parseQuery(",,")).toEqual(ok(and()));
    expect(parseQuery("(a,) b")).toEqual(ok(text("a", "b")));
    expect(parseQuery("a, or b")).toEqual(ok(or(text("a"), text("b"))));
  });

  it("a trailing comma in a value list is an error", () => {
    expect(parseQuery("state: Open,")).toEqual({
      ok: false,
      error: { message: 'expected a value after ","', offset: 12 },
    });
  });

  it("now-14d..now and <now-12h", () => {
    expect(parseQuery("created: now-14d..now")).toEqual(ok(field("created", [rel(-14, "d"), rel(0, "d")], "..")));
    expect(parseQuery("updated: <now-12h")).toEqual(ok(field("updated", [rel(-12, "h")], "<")));
    expect(parseQuery("updated: now")).toEqual(ok(field("updated", [rel(0, "d")])));
    expect(parseQuery("created: 2026-01-01, 2026-01-02")).toEqual(
      ok(field("created", [iso("2026-01-01"), iso("2026-01-02")])),
    );
  });

  it('quoted phrases are one term and \\" escapes a quote', () => {
    expect(parseQuery('"login bug" crash*')).toEqual(ok(text("login bug", "crash*")));
    expect(parseQuery('state: "say \\"hi\\""')).toEqual(ok(field("state", [t('say "hi"')])));
  });

  it("a word that starts with or/and is a word", () => {
    expect(parseQuery("order oracle android")).toEqual(ok(text("order", "oracle", "android")));
  });

  it("date errors", () => {
    expect(parseQuery("updated: yesterday")).toMatchObject({ ok: false, error: { offset: 9 } });
    expect(parseQuery("updated: >")).toMatchObject({ ok: false, error: { offset: 9 } });
    expect(parseQuery("updated: now, now-7d..now")).toMatchObject({ ok: false, error: { offset: 14 } });
  });

  it("never throws", () => {
    for (const q of randomQueries(1, 5000)) {
      const r = parseQuery(q);
      if (!r.ok) {
        // The catch-all in parseQuery would otherwise hide a parser bug behind a valid-looking error.
        expect(r.error.message).not.toBe("internal parser error");
        expect(r.error.offset).toBeGreaterThanOrEqual(0);
        expect(r.error.offset).toBeLessThanOrEqual(q.length);
        expect(r.error.message.length).toBeGreaterThan(0);
      }
    }
  });

  it("a query over QUERY_MAX_LENGTH characters is an error where it passes the cap", () => {
    expect(QUERY_MAX_LENGTH).toBe(1000);
    const at = "a".repeat(QUERY_MAX_LENGTH);
    expect(parseQuery(at)).toMatchObject({ ok: true });
    const over = parseQuery(`${at}b`);
    expect(over).toEqual({ ok: false, error: { message: `the query is longer than ${QUERY_MAX_LENGTH} characters`, offset: QUERY_MAX_LENGTH } });
    // Checked before anything else: an otherwise broken query over the cap reports the cap.
    expect(parseQuery(`(${"x ".repeat(600)}`)).toMatchObject({ ok: false, error: { offset: QUERY_MAX_LENGTH } });
  });

  it("a query over QUERY_MAX_TERMS terms is an error at the start of the first term past the cap", () => {
    expect(QUERY_MAX_TERMS).toBe(32);
    // Each field value and each free-text term (a word or a quoted phrase) is a term.
    const labels = Array.from({ length: QUERY_MAX_TERMS }, (_, i) => `label: l${i}`);
    expect(parseQuery(labels.join(" "))).toMatchObject({ ok: true });
    const extra = `${labels.join(" ")} label: last`;
    expect(parseQuery(extra)).toEqual({
      ok: false,
      error: { message: `the query has more than ${QUERY_MAX_TERMS} terms`, offset: extra.indexOf("last") },
    });
    // Values in one list, words and quoted phrases count alike.
    const mixed = `state: ${Array.from({ length: 15 }, (_, i) => `s${i}`).join(", ")} ${Array.from({ length: 13 }, (_, i) => `w${i}`).join(" ")} "q1" "q2" -x (y or z)`;
    const r = parseQuery(mixed);
    expect(r).toEqual({ ok: false, error: { message: `the query has more than ${QUERY_MAX_TERMS} terms`, offset: mixed.indexOf("z)") } });
    expect(parseQuery(mixed.replace(" or z", ""))).toMatchObject({ ok: true });
  });

  it("queryTerms counts terms as the parser does", () => {
    const ast = (q: string) => {
      const r = parseQuery(q);
      if (!r.ok) throw new Error(q);
      return r.ast;
    };
    expect(queryTerms(ast("state: a, b created: 2026-01-01..2026-02-01 updated: >now-7d login \"two words\" -x"))).toBe(7);
    // Over random queries: topped up to exactly QUERY_MAX_TERMS by queryTerms the query parses; one more does not.
    let checked = 0;
    for (const q of randomQueries(3, 2000)) {
      const r = parseQuery(q);
      if (!r.ok || q.length > 600) continue;
      const room = QUERY_MAX_TERMS - queryTerms(r.ast);
      if (room < 1) continue;
      const full = `${q} ${Array.from({ length: room }, () => "w").join(" ")}`;
      expect(parseQuery(full).ok, full).toBe(true);
      expect(parseQuery(`${full} w`), full).toMatchObject({ ok: false, error: { message: `the query has more than ${QUERY_MAX_TERMS} terms` } });
      checked++;
    }
    expect(checked).toBeGreaterThan(300);
  });

  it("a meaningful share of the random queries parse ok", () => {
    const queries = randomQueries(1, 5000);
    const parsed = queries.filter((q) => parseQuery(q).ok).length;
    expect(parsed).toBeGreaterThan(queries.length * 0.25);
  });

  it("rejects impossible calendar dates", () => {
    expect(parseQuery("created: 2024-02-29")).toEqual(ok(field("created", [iso("2024-02-29")])));
    expect(parseQuery("created: 2000-02-29")).toMatchObject({ ok: true });
    for (const bad of ["2026-02-29", "1900-02-29", "2026-13-45", "2026-00-10", "2026-04-31", "2026-01-00"]) {
      expect(parseQuery("created: " + bad)).toEqual({
        ok: false,
        error: { message: `"${bad}" is not a date (use 2026-01-31, now or now-7d)`, offset: 9 },
      });
    }
    expect(parseQuery("updated: 2026-01-01..2026-02-30")).toMatchObject({ ok: false, error: { offset: 9 } });
    expect(parseQuery("updated: >2026-02-29")).toMatchObject({ ok: false, error: { offset: 9 } });
    expect(parseQuery("created: 2026-01-01, 2026-06-31")).toMatchObject({ ok: false, error: { offset: 21 } });
  });

  it("now-0d is 0 and relative offsets are capped at 6 digits", () => {
    const r = parseQuery("created: now-0d");
    expect(r).toEqual(ok(field("created", [rel(0, "d")])));
    expect(Object.is((r as { ast: { values: { value: { offset: { amount: number } } }[] } }).ast.values[0]!.value.offset.amount, 0)).toBe(true);
    expect(parseQuery("created: now-999999d")).toEqual(ok(field("created", [rel(-999999, "d")])));
    expect(parseQuery("created: now-1000000d")).toMatchObject({ ok: false, error: { offset: 9 } });
  });

  it("randomQueries is deterministic for a seed", () => {
    expect(randomQueries(3, 50)).toEqual(randomQueries(3, 50));
    expect(randomQueries(3, 50)).not.toEqual(randomQueries(4, 50));
  });
});
