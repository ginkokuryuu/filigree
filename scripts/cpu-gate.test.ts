import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateGate, parseRouteCounts, pointFromRow, waitDecision, weightedPercentile, type Point } from "./cpu-gate.ts";

const at = Date.UTC(2026, 11, 13);
const points = (route: string, cpus: number[], weight = 1, cold = false): Point[] =>
  cpus.map((cpu) => ({ route, outcome: "ok", txId: "", cpu, wall: cpu + 1, at, weight, cold }));
const coldPoints = (route: string, cpus: number[]) => points(route, cpus, 1, true);
const repeat = (n: number, cpu: number) => Array.from({ length: n }, () => cpu);
const counts = (entries: Record<string, number>) => new Map(Object.entries(entries));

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

  // The staging run's shape (49064644563): 110 `GET /api/me` sent, sampled ~1 in 5, so the points
  // estimate 94 invocations (18 x 5 + 4 x 1).
  const ME = "GET /api/me";
  const sampledMe94 = [...points(ME, repeat(18, 2), 5), ...points(ME, [3, 3, 3, 3])];

  it("a listed route is p99-gated on its known n, whatever the sampled estimate", () => {
    const result = evaluateGate({ points: sampledMe94, overLine: [], overBudget: [] }, counts({ [ME]: 110 }));
    expect(result.routes).toEqual([
      { route: ME, estimatedInvocations: 94, knownN: 110, points: 22, p50: 2, p99: 3, max: 3, over7: 0, cold: 0, maxCold: null, p99Gated: true },
    ]);
    expect(result.failures).toEqual([]);
  });

  const SNAP = "object GET /api/w/:workspaceId/snapshot";
  const sampledSnap = [...points(SNAP, repeat(16, 2), 5), ...points(SNAP, [3, 3, 3])];

  it("known n = 105: 1 invocation over 7 ms passes, 2 fail", () => {
    const n = counts({ [SNAP]: 105 });
    expect(evaluateGate({ points: sampledSnap, overLine: points(SNAP, [8]), overBudget: [] }, n).failures).toEqual([]);
    expect(evaluateGate({ points: sampledSnap, overLine: points(SNAP, [8, 9]), overBudget: [] }, n).failures).toEqual([
      `${SNAP}: 2 of 105 invocations over 7 ms, more than 1 % (p99 above 7 ms)`,
    ]);
  });

  it("over-line points are counted by their sample interval", () => {
    // One over-line row standing for 2 invocations is 2 over 7 ms.
    const result = evaluateGate({ points: sampledSnap, overLine: points(SNAP, [8], 2), overBudget: [] }, counts({ [SNAP]: 105 }));
    expect(result.routes[0]).toMatchObject({ over7: 2 });
    expect(result.failures).toEqual([`${SNAP}: 2 of 105 invocations over 7 ms, more than 1 % (p99 above 7 ms)`]);
  });

  it("over-line points on an unlisted route do not fail by themselves, whatever its estimate", () => {
    // 50 invocations, and an unlisted route whose estimate is over 100: neither is p99-gated.
    const input = {
      points: [...points("ws tx", repeat(50, 2)), ...points(ME, repeat(24, 2), 5)],
      overLine: [...points("ws tx", [8, 9, 9]), ...points(ME, [8, 8, 8])],
      overBudget: [],
    };
    const result = evaluateGate(input);
    expect(result.routes.map((r) => [r.route, r.estimatedInvocations, r.knownN, r.over7, r.p99Gated])).toEqual([
      [ME, 120, null, 3, false],
      ["ws tx", 50, null, 3, false],
    ]);
    expect(result.failures).toEqual([]);
  });

  it("over-line rows are never counted as invocations or routes", () => {
    const overLine = [...points(SNAP, [8]), ...points(ME, [8, 8, 8])];
    const result = evaluateGate({ points: sampledSnap, overLine, overBudget: [] }, counts({ [SNAP]: 105 }));
    expect(result.routes.map((r) => [r.route, r.estimatedInvocations, r.points])).toEqual([[SNAP, 83, 19]]);
  });

  it("an over-budget point always fails, listed route or not", () => {
    const over = { ...points("ws tx", [11])[0]!, outcome: "exceededCpu", txId: "t1" };
    const result = evaluateGate({ points: points("ws tx", repeat(10, 2)), overLine: [over], overBudget: [over] });
    expect(result.routes[0]!.p99Gated).toBe(false);
    expect(result.failures).toEqual([
      "over budget: ws tx 11 ms CPU (limit 10), 12 ms wall, outcome exceededCpu, tx t1, at 2026-12-13T00:00:00.000Z",
    ]);
    const meOver = { ...points(ME, [12])[0]!, outcome: "ok" };
    const listed = evaluateGate({ points: sampledMe94, overLine: [meOver], overBudget: [meOver] }, counts({ [ME]: 110 }));
    expect(listed.failures).toEqual([`over budget: ${ME} 12 ms CPU (limit 10), 13 ms wall, outcome ok, at 2026-12-13T00:00:00.000Z`]);
  });

  // Cold invocations (an isolate's first; staging showed 8 to 24 ms on routes whose median is 1 to 2 ms) fail only
  // above COLD_CAP_MS; the 10 ms rule and the over-line rule count warm invocations only.
  it("a cold invocation over 10 ms passes up to the cold cap; over it, it fails", () => {
    const cold11 = { ...coldPoints(ME, [11])[0]!, wall: 25 };
    const pass = evaluateGate({ points: [...sampledMe94, cold11], overLine: [cold11], overBudget: [cold11] }, counts({ [ME]: 110 }));
    expect(pass.failures).toEqual([]);
    expect(pass.routes[0]).toMatchObject({ cold: 1, maxCold: 11, over7: 0 });

    const cold51 = coldPoints(ME, [51])[0]!;
    const fail = evaluateGate({ points: [...sampledMe94, cold51], overLine: [cold51], overBudget: [cold51] }, counts({ [ME]: 110 }));
    expect(fail.failures).toEqual([
      `cold start over cap: ${ME} 51 ms CPU (cold cap 50), 52 ms wall, outcome ok, at 2026-12-13T00:00:00.000Z`,
    ]);
  });

  it("a warm invocation over 10 ms fails", () => {
    const warm11 = points(ME, [11])[0]!;
    const result = evaluateGate({ points: [...sampledMe94, warm11], overLine: [warm11], overBudget: [warm11] }, counts({ [ME]: 110 }));
    expect(result.failures).toEqual([`over budget: ${ME} 11 ms CPU (limit 10), 12 ms wall, outcome ok, at 2026-12-13T00:00:00.000Z`]);
  });

  it("the over-line rule counts warm invocations only", () => {
    const n = counts({ [ME]: 110 });
    // Staging's noise: 2 of 110 `GET /api/me` at 8 and 9 ms. Cold, they pass; warm, they are 2 % and fail.
    const coldPass = evaluateGate({ points: sampledMe94, overLine: coldPoints(ME, [8, 9]), overBudget: [] }, n);
    expect(coldPass.failures).toEqual([]);
    expect(coldPass.routes[0]).toMatchObject({ over7: 0, maxCold: 9 });
    expect(evaluateGate({ points: sampledMe94, overLine: points(ME, [8, 9]), overBudget: [] }, n).failures).toEqual([
      `${ME}: 2 of 110 invocations over 7 ms, more than 1 % (p99 above 7 ms)`,
    ]);
  });

  it("a point without the cold/warm blob (an old deploy) is warm", () => {
    const row = { route: ME, outcome: "ok", txId: "", cpu: 11, wall: 12, at, weight: 1 };
    expect(pointFromRow(row).cold).toBe(false);
    expect(pointFromRow({ ...row, start: "" }).cold).toBe(false);
    expect(pointFromRow({ ...row, start: "warm" }).cold).toBe(false);
    expect(pointFromRow({ ...row, start: "cold" }).cold).toBe(true);
    // The SQL API may return numbers as strings.
    const old = pointFromRow({ ...row, cpu: "11", weight: "1" });
    expect(old).toEqual({ ...row, cold: false });
    const result = evaluateGate({ points: [...sampledMe94, old], overLine: [old], overBudget: [old] }, counts({ [ME]: 110 }));
    expect(result.failures).toEqual([`over budget: ${ME} 11 ms CPU (limit 10), 12 ms wall, outcome ok, at 2026-12-13T00:00:00.000Z`]);
  });

  it("no points fails", () => {
    expect(evaluateGate({ points: [], overLine: [], overBudget: [] }).failures).toEqual([
      "no points: is the Tail Worker attached and writing?",
    ]);
  });

  it("a listed route with no points fails (its label matches no route mark, or its points are lost)", () => {
    const result = evaluateGate({ points: sampledMe94, overLine: [], overBudget: [] }, counts({ [ME]: 110, "POST /api/auth/sign-out": 111 }));
    expect(result.failures).toEqual(["POST /api/auth/sign-out: listed with known n = 111, but it has no points"]);
  });
});

describe("route counts", () => {
  it("parses a JSON object of route marks to invocation counts", () => {
    const text = JSON.stringify({ "GET /api/me": 110, "object GET /api/w/:workspaceId/snapshot": 105 });
    expect(parseRouteCounts(text)).toEqual(counts({ "GET /api/me": 110, "object GET /api/w/:workspaceId/snapshot": 105 }));
    expect(parseRouteCounts("{}")).toEqual(new Map());
  });

  it.each([
    ["empty", ""],
    ["not JSON", "GET /api/me=110"],
    ["an array", "[110]"],
    ["null", "null"],
    ["a string count", '{"GET /api/me":"110"}'],
    ["a fractional count", '{"GET /api/me":110.5}'],
    ["a count under 100", '{"GET /api/me":99}'],
    ["an empty route", '{"":110}'],
  ])("rejects %s", (_, text) => {
    expect(() => parseRouteCounts(text)).toThrow(/--route-counts/);
  });

  it("a malformed --route-counts exits with a usage error before any query", () => {
    const script = fileURLToPath(new URL("./check-cpu-budget.ts", import.meta.url));
    const run = spawnSync(process.execPath, [script, "--since", "2026-12-13T00:00:00Z", "--route-counts", "GET /api/me=110"], {
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9" },
    });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("--route-counts");
    expect(run.stderr).toContain("Usage: node scripts/check-cpu-budget.ts");
    expect(run.stdout).not.toContain("passed");
  });
});

describe("cpu gate wait", () => {
  /** Polls in order, the last one now. */
  const polls = (...ps: [represented: number, points: number][]) => ps.map(([represented, points]) => ({ represented, points }));

  it("without sampling, reaching the expected count is done, before or at the deadline", () => {
    expect(waitDecision(polls([464, 464]), 464, false)).toMatchObject({ action: "done" });
    expect(waitDecision(polls([470, 470]), 464, true)).toMatchObject({ action: "done" });
  });

  it("without sampling, a shortfall keeps waiting, then fails at the deadline (ingestion lag)", () => {
    expect(waitDecision(polls([100, 100]), 464, false)).toEqual({ action: "wait" });
    // A plateau proves nothing here: every point is one invocation, and the rest are still missing.
    const short = polls([460, 460], [460, 460], [460, 460]);
    expect(waitDecision(short, 464, false)).toEqual({ action: "wait" });
    const d = waitDecision(short, 464, true);
    expect(d.action).toBe("fail");
    expect(d).toMatchObject({ reason: expect.stringContaining("no sampling observed") });
  });

  it("zero points fails at the deadline", () => {
    const none = polls([0, 0], [0, 0], [0, 0]);
    expect(waitDecision(none, 464, false)).toEqual({ action: "wait" });
    expect(waitDecision(none, 464, true)).toMatchObject({ action: "fail" });
  });

  it("under sampling, a row count that stopped growing over two polls is done, whatever the estimate", () => {
    // 95 points standing for 420 invocations (87.5 % of 480): the old 90 % floor failed this clean run.
    expect(waitDecision(polls([400, 90], [420, 95], [420, 95], [420, 95]), 480, false)).toMatchObject({ action: "done" });
    // And at the deadline.
    expect(waitDecision(polls([420, 95], [420, 95], [420, 95]), 480, true)).toMatchObject({ action: "done" });
  });

  it("under sampling, one poll without growth is not yet a plateau", () => {
    expect(waitDecision(polls([400, 90], [420, 95], [420, 95]).slice(1), 480, false)).toEqual({ action: "wait" });
    expect(waitDecision(polls([400, 90], [420, 95], [420, 95]), 480, false)).toEqual({ action: "wait" });
  });

  it("under sampling, an estimate past the expected count does not end the wait while rows still arrive", () => {
    expect(waitDecision(polls([300, 70], [520, 110]), 480, false)).toEqual({ action: "wait" });
  });

  it("under sampling, a row count still growing at the deadline fails", () => {
    const d = waitDecision(polls([300, 70], [380, 85], [420, 95]), 480, true);
    expect(d.action).toBe("fail");
    expect(d).toMatchObject({ reason: expect.stringContaining("still growing") });
  });
});
