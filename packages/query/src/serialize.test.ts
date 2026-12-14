import { describe, expect, it } from "vitest";
import { PARITY_CASES } from "../test/parity-cases";
import { COST_PIECES, PIECES, randomQueries } from "../test/random-query";
import type { QueryNode } from "./ast";
import { parseQuery } from "./parse";
import { serialize } from "./serialize";

/** `query` parsed, serialized and parsed again: the same AST. Returns whether `query` parsed at all. */
function roundTrips(query: string): boolean {
  const first = parseQuery(query);
  if (!first.ok) return false;
  const text = serialize(first.ast);
  const second = parseQuery(text);
  expect(second, `${JSON.stringify(query)} → ${JSON.stringify(text)}`).toEqual({ ok: true, ast: first.ast });
  return true;
}

describe("serialize", () => {
  it("serialize round-trips", () => {
    // The 3.1 generator's queries, seeded, glued and spaced and with the cost pieces: every one that parses.
    const queries = [
      ...randomQueries(37, 2000),
      ...randomQueries(38, 2000, " "),
      ...randomQueries(39, 1000, " ", [...PIECES, ...COST_PIECES]),
      ...PARITY_CASES.map((c) => c.query),
    ];
    const parsed = queries.filter(roundTrips).length;
    // Enough of them parse for the check to mean something (the generator aims at broken input too).
    expect(parsed).toBeGreaterThan(1500);
  });

  it("writes canonical text", () => {
    const canonical = (q: string) => {
      const p = parseQuery(q);
      if (!p.ok) throw new Error(p.error.message);
      return serialize(p.ast);
    };
    expect(canonical("")).toBe("");
    expect(canonical('State:Open ,  "In Progress"   LABEL: -wontfix')).toBe('state:Open, "In Progress" -label:wontfix');
    expect(canonical("a b OR c")).toBe("a b or c");
    expect(canonical("a (b or c)")).toBe("a (b or c)");
    expect(canonical("-(a b)")).toBe("-(a b)");
    expect(canonical('assignee: "me", ME, empty')).toBe('assignee:"me", me, empty');
    expect(canonical("updated: >NOW-7d created: now-0h, now updated: 2026-01-31..2026-02-01")).toBe(
      "updated:>now-7d created:now-0h, now updated:2026-01-31..2026-02-01",
    );
  });

  it("quotes what would read back as something else", () => {
    const text = (...terms: string[]): QueryNode => ({ kind: "text", terms });
    expect(serialize(text("or", "AND", "-x", "state:x", "foo:x", 'say "hi"', "a\b", "", "(x)"))).toBe(
      '"or" "AND" "-x" "state:x" foo:x "say \\"hi\\"" a\b "" "(x)"',
    );
    expect(serialize({ kind: "field", field: "assignee", op: ":", values: [{ kind: "text", value: "Ana Lima" }, { kind: "text", value: "empty" }] })).toBe(
      'assignee:"Ana Lima", "empty"',
    );
  });
});
