import { describe, expect, it } from "vitest";
import { PROJECT_COLORS, defaultProjectColor, projectColorOf } from "./entities";
import { projectColor, projectKey, projectName } from "./validate";

describe("project colours", () => {
  it("a stored colour wins over the hash", () => {
    expect(projectColorOf({ id: "p1", color: "teal" })).toBe("teal");
  });
  it("without one, a stable non-grey hash pick", () => {
    const ids = Array.from({ length: 50 }, (_, i) => `project-${i}`);
    for (const id of ids) {
      expect(projectColorOf({ id, color: null })).toBe(projectColorOf({ id }));
      expect(PROJECT_COLORS).toContain(projectColorOf({ id }));
    }
    expect(PROJECT_COLORS).not.toContain("grey");
  });
  it("the default is the first key no active project shows", () => {
    expect(defaultProjectColor("new", [])).toBe("red");
    expect(defaultProjectColor("new", [{ id: "a", color: "red" }, { id: "b", color: "amber" }])).toBe("orange");
    // A project without a stored colour counts with its hash pick.
    const legacy = { id: "legacy" };
    expect(defaultProjectColor("new", [legacy, { id: "a", color: "red" }])).not.toBe(projectColorOf(legacy));
  });
  it("once every key is taken, the new project's own hash pick", () => {
    const all = PROJECT_COLORS.map((color, i) => ({ id: `p${i}`, color }));
    expect(defaultProjectColor("new-id", all)).toBe(projectColorOf({ id: "new-id" }));
  });
  it("validates like a label colour", () => {
    expect(projectColor.parse("olive")).toBe("olive");
    expect(() => projectColor.parse("#ff0000")).toThrow();
  });
  it("project key and name rules", () => {
    expect(projectKey.parse("API2")).toBe("API2");
    expect(() => projectKey.parse("api")).toThrow();
    expect(projectName.parse("  Backend ")).toBe("Backend");
    expect(() => projectName.parse(" ")).toThrow();
    expect(() => projectName.parse("x".repeat(101))).toThrow();
  });
});
