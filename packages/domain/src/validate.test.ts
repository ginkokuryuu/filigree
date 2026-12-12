import { describe, expect, it } from "vitest";
import { issueDescription, issueTitle } from "./validate";
import { DEFAULT_WORKFLOW_STATES } from "./entities";

describe("issueTitle", () => {
  it("rejects whitespace-only", () => {
    expect(() => issueTitle.parse("  ")).toThrow();
  });
  it("trims", () => {
    expect(issueTitle.parse("  hi ")).toBe("hi");
  });
  it("accepts 255 chars, rejects 256", () => {
    expect(issueTitle.parse("a".repeat(255))).toHaveLength(255);
    expect(() => issueTitle.parse("a".repeat(256))).toThrow();
  });
});

describe("issueDescription", () => {
  it("accepts 100,000 chars, rejects 100,001", () => {
    expect(issueDescription.parse("a".repeat(100_000))).toHaveLength(100_000);
    expect(() => issueDescription.parse("a".repeat(100_001))).toThrow();
  });
  it("accepts empty", () => {
    expect(issueDescription.parse("")).toBe("");
  });
});

describe("DEFAULT_WORKFLOW_STATES", () => {
  it("lists the five default states in order", () => {
    expect(DEFAULT_WORKFLOW_STATES.map((s) => [s.name, s.category])).toEqual([
      ["Backlog", "backlog"],
      ["Todo", "unstarted"],
      ["In Progress", "started"],
      ["Done", "completed"],
      ["Canceled", "canceled"],
    ]);
  });
});
