import { memberNameIndex, parseQuery, resolveQuery, type ResolvedQuery } from "@filigree/query";
import { describe, expect, it } from "vitest";
import { narrows } from "./query-narrowing";

const resolved = (q: string): ResolvedQuery => {
  const p = parseQuery(q);
  if (!p.ok) throw new Error(p.error.message);
  return resolveQuery(p.ast, {
    me: "u1",
    now: 1_000_000,
    projectsByKey: new Map([["WEB", "p1"]]),
    membersByName: memberNameIndex([{ id: "u1", name: "Ada" }]),
    statesByName: new Map([["todo", ["s1"]]]),
    labelsByName: new Map([["bug", "l1"]]),
  });
};
const n = (a: string, b: string) => narrows(resolved(a), resolved(b));

describe("narrows (incremental filtering while typing)", () => {
  it("a longer prefix of the word being typed, and another term, narrow", () => {
    expect(n("", "c*")).toBe(true);
    expect(n("c*", "ca*")).toBe(true);
    expect(n("cach*", "cache*")).toBe(true);
    expect(n("cach*", "cache")).toBe(true);
    expect(n("login", "login c*")).toBe(true);
    expect(n("label: bug log*", "label: bug logi* state: Todo")).toBe(true);
    expect(n("foo-ba*", "foo-bar*")).toBe(true);
    expect(n("web-1*", "web-12*")).toBe(true);
  });

  it("anything else does not: a deleted character, an exact word grown, a key appearing, or, not, a changed field", () => {
    expect(n("cache*", "cach*")).toBe(false);
    expect(n("cache", "cache*")).toBe(false);
    expect(n("cache", "caches")).toBe(false);
    // `web*` matches text; `web-1*` also matches WEB-1x by key, whatever its text.
    expect(n("web*", "web-1*")).toBe(false);
    expect(n("a or b*", "a or bc*")).toBe(false);
    expect(n("label: bug", "label: bug, empty")).toBe(false);
    expect(n("-cach*", "-cache*")).toBe(false);
    expect(n("state: Todo x*", "x*")).toBe(false);
  });
});
