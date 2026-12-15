import { describe, expect, it } from "vitest";
import { effectiveScopes } from "./agents";

describe("effectiveScopes", () => {
  it("a viewer's write and delete are not allowed", () => {
    expect(effectiveScopes(["read", "write", "delete"], "viewer")).toEqual([
      { scope: "read", label: "Read", allowed: true, note: null },
      { scope: "write", label: "Write", allowed: false, note: "not allowed for viewers" },
      { scope: "delete", label: "Delete", allowed: false, note: "not allowed for viewers" },
    ]);
  });
  it("a member can do all three", () => {
    expect(effectiveScopes(["read", "write", "delete"], "member").every((s) => s.allowed)).toBe(true);
  });
  it("a role not known here leaves every scope unqualified", () => {
    expect(effectiveScopes(["write"], undefined)).toEqual([{ scope: "write", label: "Write", allowed: true, note: null }]);
  });
  it("an unknown scope is kept by name and never allowed", () => {
    expect(effectiveScopes(["admin"], "owner")).toEqual([{ scope: "admin", label: "admin", allowed: false, note: "not a Filigree scope" }]);
  });
});
