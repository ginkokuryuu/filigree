import { describe, expect, it } from "vitest";
import { planLimits, resolvePlan } from "../src/config/plan";

describe("planLimits (Task 4.3, decision 0009)", () => {
  it("defaults to free limits when PLAN is unset or unknown", () => {
    expect(resolvePlan(undefined)).toBe("free");
    expect(resolvePlan("")).toBe("free");
    expect(resolvePlan("enterprise")).toBe("free");

    const limits = planLimits();
    expect(limits).toEqual({
      objectStorageBytes: 1024 ** 3,
      newProjectObjectIssues: 5_000,
      newProjectObjectBytes: 50 * 1024 * 1024,
    });
  });

  it("returns paid limits when PLAN is 'paid' (case-insensitive)", () => {
    expect(resolvePlan("paid")).toBe("paid");
    expect(resolvePlan("  PAID ")).toBe("paid");

    expect(planLimits("paid")).toEqual({
      objectStorageBytes: 10 * 1024 ** 3,
      newProjectObjectIssues: 25_000,
      newProjectObjectBytes: 250 * 1024 * 1024,
    });
  });
});
