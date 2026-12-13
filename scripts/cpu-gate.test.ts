import { describe, expect, it } from "vitest";
import { evaluateGate, waitDecision, weightedPercentile, type Point } from "./cpu-gate.ts";

const at = Date.UTC(2026, 11, 13);
const points = (route: string, cpus: number[], weight = 1): Point[] =>
  cpus.map((cpu) => ({ route, outcome: "ok", txId: "", cpu, wall: cpu + 1, at, weight }));
const repeat = (n: number, cpu: number) => Array.from({ length: n }, () => cpu);

describe("cpu gate", () => {
  it("weighted nearest-rank percentile (table only)", () => {
    expect(weightedPercentile(points("r", [...repeat(99, 2), 9]), 0.99)).toBe(2);
    expect(weightedPercentile(points("r", [...repeat(98, 2), 9, 9]), 0.99)).toBe(9);
    // Each point stands for `weight` invocations: 3 points x 4 = 12, rank ceil(0.99 x 12) = 12.
    expect(weightedPercentile(points("r", [1, 3, 5], 4), 0.99)).toBe(5);
    expect(weightedPercentile(points("r", [1, 3, 5], 4), 0.5)).toBe(3);
    // A heavy low point outweighs light high ones: 1 x 200, then 9 x 1.
    expect(weightedPercentile([...points("r", [1], 200), ...points("r", [9])], 0.99)).toBe(1);
  });

  // The staging run's shape (49061551237): 106 snapshot pages kept as sampled points, one page at 8 ms
  // kept with weight 4, so the weighted p99 is 8.
  const ROUTE = "object GET /api/w/:workspaceId/snapshot";
  const sampled106 = [...points(ROUTE, repeat(25, 2), 4), ...points(ROUTE, [8], 4), ...points(ROUTE, [3, 3])];

  it("1 invocation over 7 ms in 106 passes, whatever the weighted p99", () => {
    const result = evaluateGate({ points: sampled106, overLine: points(ROUTE, [8]), overBudget: [] });
    expect(result.routes).toEqual([
      { route: ROUTE, invocations: 106, points: 28, p50: 2, p99: 8, max: 8, over7: 1, p99Gated: true },
    ]);
    expect(result.failures).toEqual([]);
  });

  it("2 invocations over 7 ms in 106 fail", () => {
    const result = evaluateGate({ points: sampled106, overLine: points(ROUTE, [8, 9]), overBudget: [] });
    expect(result.failures).toEqual([`${ROUTE}: 2 of 106 invocations over 7 ms, more than 1 % (p99 above 7 ms)`]);
  });

  it("over-line points on a route under 100 invocations do not fail by themselves", () => {
    const result = evaluateGate({ points: points("ws tx", repeat(50, 2)), overLine: points("ws tx", [8, 9, 9]), overBudget: [] });
    expect(result.routes[0]).toMatchObject({ invocations: 50, over7: 3, p99Gated: false });
    expect(result.failures).toEqual([]);
  });

  it("over-line rows are never counted as invocations", () => {
    const overLine = [...points(ROUTE, [8]), ...points("GET /api/me", [8, 8, 8])];
    const result = evaluateGate({ points: sampled106, overLine, overBudget: [] });
    expect(result.routes.map((r) => [r.route, r.invocations, r.points])).toEqual([[ROUTE, 106, 28]]);
    // Dropping one weight-4 regular point leaves 102 invocations; the 5 over-line rows add none (5 > 1.02: fails).
    const short = evaluateGate({ points: sampled106.slice(1), overLine: points(ROUTE, repeat(5, 8)), overBudget: [] });
    expect(short.routes[0]).toMatchObject({ invocations: 102, over7: 5, p99Gated: true });
    expect(short.failures).toHaveLength(1);
  });

  it("an over-budget point always fails, whatever the route's count", () => {
    const over = { ...points("ws tx", [11])[0]!, outcome: "exceededCpu", txId: "t1" };
    const result = evaluateGate({ points: points("ws tx", repeat(10, 2)), overLine: [over], overBudget: [over] });
    expect(result.routes[0]!.p99Gated).toBe(false);
    expect(result.failures).toEqual([
      "over budget: ws tx 11 ms CPU (limit 10), 12 ms wall, outcome exceededCpu, tx t1, at 2026-12-13T00:00:00.000Z",
    ]);
  });

  it("no points fails", () => {
    expect(evaluateGate({ points: [], overLine: [], overBudget: [] }).failures).toEqual([
      "no points: is the Tail Worker attached and writing?",
    ]);
  });

  it("a route meant to be p99-gated fails when it is not", () => {
    const required = ["GET /api/me", "POST /api/auth/sign-out"];
    // /api/me lost points and fell under 100; sign-out has none at all.
    const result = evaluateGate({ points: points("GET /api/me", repeat(99, 2)), overLine: [], overBudget: [] }, required);
    expect(result.failures).toEqual([
      "GET /api/me: meant to be p99-gated, but it has only 99 invocations (< 100)",
      "POST /api/auth/sign-out: meant to be p99-gated, but it has no points",
    ]);
    // Gated as meant: no failure.
    const both = [...points("GET /api/me", repeat(110, 2)), ...points("POST /api/auth/sign-out", repeat(110, 2))];
    expect(evaluateGate({ points: both, overLine: [], overBudget: [] }, required).failures).toEqual([]);
  });
});

describe("cpu gate wait", () => {
  it("reaching the expected count is done, before or at the deadline", () => {
    expect(waitDecision({ represented: 464, points: 464 }, 464, false)).toEqual({ action: "done" });
    expect(waitDecision({ represented: 500, points: 200 }, 464, true)).toEqual({ action: "done" });
  });

  it("a shortfall before the deadline keeps waiting", () => {
    expect(waitDecision({ represented: 100, points: 100 }, 464, false)).toEqual({ action: "wait" });
  });

  it("a shortfall at the deadline without sampling fails (ingestion lag)", () => {
    const d = waitDecision({ represented: 460, points: 460 }, 464, true);
    expect(d.action).toBe("fail");
    expect(d).toMatchObject({ reason: expect.stringContaining("no sampling observed") });
  });

  it("a shortfall at the deadline under sampling proceeds within the tolerance only", () => {
    // 200 points standing for 440 invocations: sampled, 440 >= 0.9 x 464.
    expect(waitDecision({ represented: 440, points: 200 }, 464, true)).toMatchObject({ action: "proceed" });
    // Sampled but under 90 %: fails.
    expect(waitDecision({ represented: 400, points: 150 }, 464, true)).toMatchObject({ action: "fail" });
  });
});

