import { describe, expect, it } from "vitest";
import { matchesText, searchIssues } from "./command-palette";

const issue = (key: string | null, title: string, updatedAt = 0) => ({ id: `${key ?? "new"}-${title}`, key, title, updatedAt });

describe("searchIssues (the palette's Issues group)", () => {
  const issues = [
    issue("WEB-1", "Login button does nothing in Safari", 10),
    issue("WEB-12", "Add CSV export", 30),
    issue("WEB-120", "Export the board", 20),
    issue("API-12", "Rate limit the export endpoint", 5),
    issue(null, "Draft export notes", 40),
  ];

  it("finds nothing for an empty query", () => {
    expect(searchIssues(issues, "  ")).toEqual([]);
  });

  it("puts the exact key first, then keys it starts, then titles", () => {
    expect(searchIssues(issues, "web-12").map((i) => i.key)).toEqual(["WEB-12", "WEB-120"]);
    expect(searchIssues(issues, "12").map((i) => i.key)).toEqual(["WEB-12", "API-12", "WEB-120"]);
  });

  it("matches every word of the query in the key or title, most recently updated first", () => {
    expect(searchIssues(issues, "export").map((i) => i.title)).toEqual([
      "Export the board",
      "Draft export notes",
      "Add CSV export",
      "Rate limit the export endpoint",
    ]);
    expect(searchIssues(issues, "export api").map((i) => i.key)).toEqual(["API-12"]);
  });

  it("returns at most the limit", () => {
    expect(searchIssues(issues, "e", 2)).toHaveLength(2);
  });
});

describe("matchesText", () => {
  it("matches when every word appears, ignoring case", () => {
    expect(matchesText("Go to My issues", "my iss")).toBe(true);
    expect(matchesText("Go to My issues", "inbox")).toBe(false);
    expect(matchesText("Anything", "")).toBe(true);
  });
});
