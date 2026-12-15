import { describe, expect, it } from "vitest";
import type { QueryNode } from "./ast";
import { parseQuery } from "./parse";
import { EPOCH_MAX, EPOCH_MIN, memberNameIndex, resolveQuery, type ResolveContext, type ResolvedQuery } from "./resolve";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 30, 0); // 2026-06-15 12:30 UTC

const members = [
  { id: "u-ana1", name: "Ana Ruiz" },
  { id: "u-ana2", name: "Ana Gómez" },
  { id: "u-bo", name: "Bo" },
];
const ctx = (over: Partial<ResolveContext> = {}): ResolveContext => ({
  me: "u-me",
  now: NOW,
  projectsByKey: new Map([["WEB", "p-web"], ["API", "p-api"]]),
  membersByName: memberNameIndex(members),
  statesByName: new Map([["open", ["s-web-open", "s-api-open"]], ["review", ["s-web-review"]]]),
  labelsByName: new Map([["bug", "l-bug"], ["café", "l-cafe"]]),
  ...over,
});
const ast = (q: string): QueryNode => {
  const r = parseQuery(q);
  if (!r.ok) throw new Error(r.error.message);
  return r.ast;
};
const res = (q: string, c: ResolveContext = ctx()): ResolvedQuery => resolveQuery(ast(q), c);
const ranges = (q: string, c?: ResolveContext) => {
  const r = res(q, c);
  if (r.kind !== "date") throw new Error("not a date node: " + r.kind);
  return r.ranges;
};
const utc = (y: number, m: number, d: number, h = 0) => Date.UTC(y, m - 1, d, h);

describe("resolveQuery", () => {
  it("me resolves to ctx.me", () => {
    expect(res("assignee: me")).toEqual({ kind: "assignee", ids: ["u-me"], none: false });
    expect(res("reporter: me")).toEqual({ kind: "reporter", ids: ["u-me"] });
  });

  it("now-7d resolves against a fixed now", () => {
    expect(ranges("updated: >now-7d")).toEqual([{ from: NOW - 7 * DAY + 1, to: EPOCH_MAX }]);
    expect(ranges("updated: <now-7d")).toEqual([{ from: EPOCH_MIN, to: NOW - 7 * DAY }]);
    expect(ranges("created: now-2h..now")).toEqual([{ from: NOW - 2 * 3_600_000, to: NOW + 1 }]);
    expect(ranges("created: >now-1w")).toEqual([{ from: NOW - 7 * DAY + 1, to: EPOCH_MAX }]);
  });

  it("months are calendar months in UTC with the day clamped", () => {
    const c = ctx({ now: utc(2026, 3, 31, 10) });
    expect(ranges("created: <now-1m", c)).toEqual([{ from: EPOCH_MIN, to: utc(2026, 2, 28, 10) }]);
    const leap = ctx({ now: utc(2028, 3, 31, 10) });
    expect(ranges("created: <now-1m", leap)).toEqual([{ from: EPOCH_MIN, to: utc(2028, 2, 29, 10) }]);
    const jan = ctx({ now: utc(2026, 1, 15) });
    expect(ranges("created: <now-2m", jan)).toEqual([{ from: EPOCH_MIN, to: utc(2025, 11, 15) }]);
  });

  it("a plain date is the whole UTC day", () => {
    expect(ranges("updated: 2026-01-01")).toEqual([{ from: utc(2026, 1, 1), to: utc(2026, 1, 2) }]);
  });

  it("> and < on dates use day boundaries", () => {
    expect(ranges("updated: >2026-01-01")).toEqual([{ from: utc(2026, 1, 2), to: EPOCH_MAX }]);
    expect(ranges("updated: <2026-01-01")).toEqual([{ from: EPOCH_MIN, to: utc(2026, 1, 1) }]);
  });

  it("a date range includes the end day; relative ends are exact", () => {
    expect(ranges("created: 2026-01-01..2026-01-31")).toEqual([{ from: utc(2026, 1, 1), to: utc(2026, 2, 1) }]);
    expect(ranges("created: 2026-01-01..now")).toEqual([{ from: utc(2026, 1, 1), to: NOW + 1 }]);
    expect(ranges("created: now-1d..2026-12-31")).toEqual([{ from: NOW - DAY, to: utc(2027, 1, 1) }]);
  });

  it("a reversed range matches nothing", () => {
    expect(ranges("created: 2026-02-01..2026-01-01")).toEqual([]);
  });

  it("a comma list of dates is the union of those days", () => {
    expect(ranges("created: 2026-01-01, 2026-03-05")).toEqual([
      { from: utc(2026, 1, 1), to: utc(2026, 1, 2) },
      { from: utc(2026, 3, 5), to: utc(2026, 3, 6) },
    ]);
    expect(ranges("created: now")).toEqual([{ from: utc(2026, 6, 15), to: utc(2026, 6, 16) }]);
  });

  it("an invalid ISO date resolves to an impossible match, never throwing", () => {
    const f = (field: "created" | "updated", op: ":" | ">" | "<" | "..", ...dates: string[]): QueryNode => ({
      kind: "field", field, op, values: dates.map((value) => ({ kind: "date", value })),
    });
    expect(resolveQuery(f("created", ":", "2026-02-30"), ctx())).toEqual({ kind: "date", field: "created", ranges: [] });
    expect(resolveQuery(f("created", ":", "nonsense"), ctx())).toEqual({ kind: "date", field: "created", ranges: [] });
    expect(resolveQuery(f("updated", "..", "2026-13-01", "2026-12-01"), ctx())).toEqual({ kind: "date", field: "updated", ranges: [] });
    expect(resolveQuery(f("updated", ">", "2026-00-10"), ctx())).toEqual({ kind: "date", field: "updated", ranges: [] });
    expect(resolveQuery(f("created", ":", "2026-02-30", "2026-01-01"), ctx())).toEqual({
      kind: "date", field: "created", ranges: [{ from: utc(2026, 1, 1), to: utc(2026, 1, 2) }],
    });
  });

  it("empty on a date field is an impossible match", () => {
    // The parser rejects this, so build the AST by hand.
    const node: QueryNode = { kind: "field", field: "created", op: ":", values: [{ kind: "empty" }] };
    expect(resolveQuery(node, ctx())).toEqual({ kind: "date", field: "created", ranges: [] });
  });

  it("state names map to all matching state IDs across projects, Review included", () => {
    expect(res("state: Open")).toEqual({ kind: "state", ids: ["s-web-open", "s-api-open"] });
    expect(res("state: OPEN, review")).toEqual({ kind: "state", ids: ["s-web-open", "s-api-open", "s-web-review"] });
  });

  it("projects match by key, case-insensitively", () => {
    expect(res("project: web, Api")).toEqual({ kind: "project", ids: ["p-web", "p-api"] });
    expect(res("project: nope")).toEqual({ kind: "project", ids: [] });
  });

  it("an unknown label gives no results", () => {
    expect(res("label: nonexistent")).toEqual({ kind: "label", ids: [], none: false });
    expect(res("label: Bug")).toEqual({ kind: "label", ids: ["l-bug"], none: false });
  });

  it("label names are NFC-normalised", () => {
    const decomposed = "café";
    expect(res(`label: "${decomposed}"`)).toEqual({ kind: "label", ids: ["l-cafe"], none: false });
  });

  it('two members named Ana: "ana" matches nothing, "Ana Ruiz" matches one', () => {
    expect(res("assignee: ana")).toEqual({ kind: "assignee", ids: [], none: false });
    expect(res('assignee: "Ana Ruiz"')).toEqual({ kind: "assignee", ids: ["u-ana1"], none: false });
    expect(res('assignee: "ana gómez"')).toEqual({ kind: "assignee", ids: ["u-ana2"], none: false });
    expect(res("assignee: bo")).toEqual({ kind: "assignee", ids: ["u-bo"], none: false });
    expect(res("reporter: nobody")).toEqual({ kind: "reporter", ids: [] });
  });

  it("memberNameIndex keys the full name and the first word", () => {
    const idx = memberNameIndex(members);
    expect(idx.get("ana")).toEqual(["u-ana1", "u-ana2"]);
    expect(idx.get("ana ruiz")).toEqual(["u-ana1"]);
    expect(idx.get("bo")).toEqual(["u-bo"]);
  });

  it("a full name wins over another member's first word; an ambiguous first word still matches nothing (final review C-I3)", () => {
    const c = ctx({ membersByName: memberNameIndex([{ id: "u-sam", name: "Sam" }, { id: "u-samlee", name: "Sam Lee" }, ...members]) });
    // The Filter menu writes the name as shown: `assignee: Sam` is Sam, not nobody.
    expect(res("assignee: Sam", c)).toEqual({ kind: "assignee", ids: ["u-sam"], none: false });
    expect(res('assignee: "Sam Lee"', c)).toEqual({ kind: "assignee", ids: ["u-samlee"], none: false });
    // With no full name "Ana", the first word is shared by two members: ambiguous.
    expect(res("assignee: Ana", c)).toEqual({ kind: "assignee", ids: [], none: false });
    // The order members come in does not matter.
    const reversed = ctx({ membersByName: memberNameIndex([{ id: "u-samlee", name: "Sam Lee" }, { id: "u-sam", name: "Sam" }]) });
    expect(res("reporter: sam", reversed)).toEqual({ kind: "reporter", ids: ["u-sam"] });
  });

  it("priority: urgent resolves to 1", () => {
    expect(res("priority: urgent")).toEqual({ kind: "priority", values: [1] });
    expect(res("priority: None, HIGH, medium, low")).toEqual({ kind: "priority", values: [0, 2, 3, 4] });
    expect(res("priority: bogus")).toEqual({ kind: "priority", values: [] });
  });

  it("empty means: no assignee, no labels, no priority; never matches project, state or reporter", () => {
    expect(res("assignee: empty")).toEqual({ kind: "assignee", ids: [], none: true });
    expect(res("assignee: me, empty")).toEqual({ kind: "assignee", ids: ["u-me"], none: true });
    expect(res("label: empty")).toEqual({ kind: "label", ids: [], none: true });
    expect(res("priority: empty")).toEqual({ kind: "priority", values: [0] });
    expect(res("project: empty")).toEqual({ kind: "project", ids: [] });
    expect(res("state: empty")).toEqual({ kind: "state", ids: [] });
    expect(res("reporter: empty")).toEqual({ kind: "reporter", ids: [] });
  });

  it("keeps the boolean structure", () => {
    expect(res("-label: bug or (state: open login)")).toEqual({
      kind: "or",
      children: [
        { kind: "not", child: { kind: "label", ids: ["l-bug"], none: false } },
        { kind: "and", children: [
          { kind: "state", ids: ["s-web-open", "s-api-open"] },
          { kind: "text", terms: [{ text: "login" }] },
        ] },
      ],
    });
  });

  it("WEB-12 in free text carries a key alternative", () => {
    expect(res("WEB-12")).toEqual({ kind: "text", terms: [{ text: "WEB-12", key: { projectId: "p-web", digits: "12", prefix: false } }] });
    expect(res("web-1*")).toEqual({ kind: "text", terms: [{ text: "web-1*", key: { projectId: "p-web", digits: "1", prefix: true } }] });
    expect(res("ZZZ-1")).toEqual({ kind: "text", terms: [{ text: "ZZZ-1" }] });
    expect(res("WEB-x login")).toEqual({ kind: "text", terms: [{ text: "WEB-x" }, { text: "login" }] });
  });
});
