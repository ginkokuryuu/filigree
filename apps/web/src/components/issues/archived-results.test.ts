import { describe, expect, it } from "vitest";
import { liveQuery } from "@/lib/display";
import { archivedSearchUrl, serverQuery } from "./archived-results";

describe("Include archived's server query", () => {
  it("is the bar's query as typed, with the page's scope ANDed in (M10)", () => {
    expect(serverQuery("login", null)).toBe("login");
    expect(serverQuery("  login   State:Todo ", null)).toBe("  login   State:Todo ");
    expect(serverQuery("login", { project: "WEB" })).toBe("project:WEB login");
    expect(serverQuery("a or b", { project: "WEB" })).toBe("project:WEB (a or b)");
    expect(serverQuery("", { assignee: "me" })).toBe("assignee:me");
    expect(serverQuery("", null)).toBe("");
    // A query that does not parse asks nothing.
    expect(serverQuery("state:", null)).toBeNull();
  });

  it("the server query for Include archived is unchanged by the live prefix: the word being typed goes exact", () => {
    // The list filters by `cach*` while the caret ends the word; the server is asked for `cach`.
    expect(liveQuery("cach", 4)).toBe("cach*");
    expect(serverQuery("cach", null)).toBe("cach");
    expect(archivedSearchUrl("w1", serverQuery("cach", null)!, null)).toBe("/api/w/w1/search?q=cach&archived=only");
    expect(archivedSearchUrl("w 1", "a b", "c1")).toBe("/api/w/w%201/search?q=a+b&archived=only&cursor=c1");
  });
});
