import { describe, expect, it } from "vitest";
import { formatIssueKey, isValidProjectKey } from "./keys";

describe("formatIssueKey", () => {
  it("joins project key and number", () => {
    expect(formatIssueKey("WEB", 123)).toBe("WEB-123");
  });
});

describe("isValidProjectKey", () => {
  it.each(["WEB", "A1", "ABCDEFGHIJ"])("accepts %s", (k) => {
    expect(isValidProjectKey(k)).toBe(true);
  });
  it.each(["web", "W", "1AB", "ABCDEFGHIJK", "", "WE-B"])("rejects %s", (k) => {
    expect(isValidProjectKey(k)).toBe(false);
  });
});
