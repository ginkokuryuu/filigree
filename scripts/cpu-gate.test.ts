import { describe, expect, it } from "vitest";
import { evaluateGate, weightedPercentile, type Point } from "./cpu-gate.ts";

const at = Date.UTC(2026, 11, 13);
const points = (route: string, cpus: number[], weight = 1): Point[] =>
  cpus.map((cpu) => ({ route, outcome: "ok", txId: "", cpu, wall: cpu + 1, at, weight }));
const repeat = (n: number, cpu: number) => Array.from({ length: n }, () => cpu);

describe("cpu gate", () => {
  it("weighted nearest-rank percentile", () => {
    expect(weightedPercentile(points("r", [...repeat(99, 2), 9]), 0.99)).toBe(2);
    expect(weightedPercentile(points("r", [...repeat(98, 2), 9, 9]), 0.99)).toBe(9);
    // Each point stands for `weight` invocations: 3 points x 4 = 12, rank ceil(0.99 x 12) = 12.
    expect(weightedPercentile(points("r", [1, 3, 5], 4), 0.99)).toBe(5);
    expect(weightedPercentile(points("r", [1, 3, 5], 4), 0.5)).toBe(3);
    // A heavy low point outweighs light high ones: 1 x 200, then 9 x 1.
    expect(weightedPercentile([...points("r", [1], 200), ...points("r", [9])], 0.99)).toBe(1);
  });

  it("a route under 100 invocations is not p99-gated", () => {
    // 99 invocations, 2 of them at 9 ms: p99 is 9, but the route is gated by the 10 ms rule only.
    const result = evaluateGate(points("ws tx", [...repeat(97, 2), 9, 9]), []);
    expect(result.failures).toEqual([]);
    expect(result.routes).toEqual([
      { route: "ws tx", invocations: 99, points: 99, p50: 2, p99: 9, max: 9, p99Gated: false },
    ]);
  });

  it("a route with 100 or more invocations is p99-gated", () => {
    const over = evaluateGate(points("GET /api/me", [...repeat(98, 2), 8, 8]), []);
    expect(over.routes[0]!.p99Gated).toBe(true);
    expect(over.failures).toEqual(["GET /api/me: p99 8 ms is above 7 ms"]);

    // 1 % above 7 by design passes: 99 at 2 ms and 1 at 9 ms, p99 2.
    expect(evaluateGate(points("GET /api/me", [...repeat(99, 2), 9]), []).failures).toEqual([]);
    // Sampled points count by weight: 25 points x 4 = 100 invocations.
    const sampled = evaluateGate(points("GET /api/me", [...repeat(24, 2), 8], 4), []);
    expect(sampled.routes[0]).toMatchObject({ invocations: 100, points: 25, p99: 8, p99Gated: true });
    expect(sampled.failures).toHaveLength(1);
  });

  it("an over-budget point always fails, whatever the route's count", () => {
    const over = { ...points("ws tx", [11])[0]!, outcome: "exceededCpu", txId: "t1" };
    const result = evaluateGate(points("ws tx", repeat(10, 2)), [over]);
    expect(result.routes[0]!.p99Gated).toBe(false);
    expect(result.failures).toEqual([
      "over budget: ws tx 11 ms CPU (limit 10), 12 ms wall, outcome exceededCpu, tx t1, at 2026-12-13T00:00:00.000Z",
    ]);
  });

  it("no points fails", () => {
    expect(evaluateGate([], []).failures).toEqual(["no points: is the Tail Worker attached and writing?"]);
  });
});
