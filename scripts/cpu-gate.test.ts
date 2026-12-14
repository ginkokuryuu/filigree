import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateGate, invocationFromRow, isCold, percentileMs, waitDecision, warmTally, type Invocation } from "./cpu-gate.ts";

const AT = "2026-12-14 01:21:32";
const worker = (cpuUs: number, startupUs = 0, status = "success", weight = 1): Invocation => ({ source: "worker", at: AT, type: "fetch", status, cpuUs, startupUs, weight });
const object = (cpuUs: number, type = "http", status = "success", weight = 1): Invocation => ({ source: "object", at: AT, type, status, cpuUs, startupUs: null, weight });
const many = (n: number, make: () => Invocation) => Array.from({ length: n }, make);

describe("cpu gate", () => {
  it("reads rows of both datasets; numbers may come back as strings", () => {
    const row = { timestamp: AT, invocationType: "fetch", status: "success", cpuTimeUs: "14831", startupCpuTimeUs: "97679", sampleInterval: "2" };
    expect(invocationFromRow("worker", row)).toEqual({ source: "worker", at: AT, type: "fetch", status: "success", cpuUs: 14831, startupUs: 97679, weight: 2 });
    const objectRow = { timestamp: AT, invocationType: "jsrpc", status: "success", cpuTimeUs: 1401, sampleInterval: 1 };
    expect(invocationFromRow("object", objectRow)).toEqual({ source: "object", at: AT, type: "jsrpc", status: "success", cpuUs: 1401, startupUs: null, weight: 1 });
  });

  it("only a Worker row with startup CPU is cold; an object row never is", () => {
    expect(isCold(worker(14_831, 97_679))).toBe(true);
    expect(isCold(worker(5_000))).toBe(false);
    expect(isCold(object(14_000))).toBe(false);
  });

  it("a clean window passes, with a summary per source and invocation type", () => {
    // Staging's shape (2026-12-14): one cold Worker invocation at 14.8 ms CPU, the rest 2 to 9 ms; some rows
    // stand for several invocations.
    const result = evaluateGate(
      [...many(90, () => worker(2_300)), ...many(9, () => worker(2_300, 0, "success", 3)), worker(8_867), worker(14_831, 97_679)],
      [...many(20, () => object(1_400, "jsrpc")), object(5_567)],
    );
    expect(result.failures).toEqual([]);
    expect(result.summary).toEqual([
      { source: "object", type: "http", rows: 1, invocations: 1, cold: 0, p50Ms: 5.57, p99Ms: 5.57, maxWarmMs: 5.57, maxColdMs: null, over10: 0, over10Share: 0 },
      { source: "object", type: "jsrpc", rows: 20, invocations: 20, cold: 0, p50Ms: 1.4, p99Ms: 1.4, maxWarmMs: 1.4, maxColdMs: null, over10: 0, over10Share: 0 },
      { source: "worker", type: "fetch", rows: 101, invocations: 119, cold: 1, p50Ms: 2.3, p99Ms: 8.87, maxWarmMs: 8.87, maxColdMs: 14.83, over10: 0, over10Share: 0 },
    ]);
    // The cold one is not a warm invocation: 118 Worker plus 21 object.
    expect(result.warm).toEqual({ invocations: 139, overLimit: 0, share: 0 });
  });

  it("a rare warm spike over 10 ms passes: at most 1 % of warm invocations, counted by sample interval", () => {
    // Staging's 2026-12-14 shape: one 13.1 ms download among about 370 Worker and 340 object invocations.
    const spike = worker(13_144);
    const result = evaluateGate([...many(369, () => worker(2_000)), spike], [...many(340, () => object(1_000, "jsrpc"))]);
    expect(result.failures).toEqual([]);
    expect(result.warm).toEqual({ invocations: 710, overLimit: 1, share: 1 / 710 });
    expect(result.summary.find((s) => s.source === "worker")).toMatchObject({ maxWarmMs: 13.14, over10: 1, over10Share: 1 / 370 });
    // Exactly 1 % passes; one more fails.
    const atShare = evaluateGate([...many(98, () => worker(2_000)), worker(11_000)], [object(1_000)]);
    expect(atShare.warm).toEqual({ invocations: 100, overLimit: 1, share: 0.01 });
    expect(atShare.failures).toEqual([]);
    expect(evaluateGate([...many(97, () => worker(2_000)), worker(11_000), worker(10_500)], [object(1_000)]).failures).toEqual([
      `2 of 100 warm invocations over 10 ms (2 %), more than 1 %: worker fetch at ${AT} UTC: 11 ms CPU (warm), status success, stands for 1; ` +
        `worker fetch at ${AT} UTC: 10.5 ms CPU (warm), status success, stands for 1`,
    ]);
  });

  it("the share counts each row by its sample interval, not stored rows", () => {
    // 2 rows over 10 ms among 100 stored rows (2 % of rows), but the 98 others stand for 5 invocations each:
    // with the one object row, 2 of 493 invocations, 0.41 %, passes.
    const light = evaluateGate([...many(98, () => worker(2_000, 0, "success", 5)), worker(11_000), worker(12_000)], [object(1_000)]);
    expect(light.warm).toEqual({ invocations: 493, overLimit: 2, share: 2 / 493 });
    expect(light.failures).toEqual([]);
    // 1 row over 10 ms standing for 3 invocations among 101: 2.97 %, fails.
    const heavy = evaluateGate([...many(97, () => worker(2_000)), worker(11_000, 0, "success", 3)], [object(1_000)]);
    expect(heavy.warm).toEqual({ invocations: 101, overLimit: 3, share: 3 / 101 });
    expect(heavy.failures).toHaveLength(1);
    expect(heavy.failures[0]).toMatch(/^3 of 101 warm invocations over 10 ms \(2\.97 %\), more than 1 %/);
    // Cold rows are left out of both counts.
    expect(warmTally([worker(30_000, 40_000, "success", 4), worker(2_000, 0, "success", 2)])).toEqual({ invocations: 2, overLimit: 0, share: 0 });
  });

  it("any warm invocation over 20 ms fails, however rare; exactly 20 ms passes the cap", () => {
    const base = many(500, () => worker(2_000));
    expect(evaluateGate([...base, worker(20_000)], [object(1_000)]).failures).toEqual([]);
    expect(evaluateGate([...base, worker(20_001)], [object(1_000)]).failures).toEqual([
      `warm over the 20 ms cap: worker fetch at ${AT} UTC: 20 ms CPU (warm), status success, stands for 1`,
    ]);
  });

  it("a cold Worker invocation passes up to the 50 ms cap; over it, it fails", () => {
    expect(evaluateGate([worker(49_000, 40_000)], [object(1_000)]).failures).toEqual([]);
    expect(evaluateGate([worker(50_500, 40_000)], [object(1_000)]).failures).toEqual([
      `cold start over the 50 ms cap: worker fetch at ${AT} UTC: 50.5 ms CPU (cold, startup 40 ms), status success, stands for 1`,
    ]);
  });

  it("an object invocation has no cold flag, so it is held to both warm rules", () => {
    // One slow snapshot page among many object invocations: within the share.
    expect(evaluateGate([worker(2_000)], [...many(150, () => object(2_500)), object(10_370)]).failures).toEqual([]);
    // Over the 20 ms cap.
    expect(evaluateGate([...many(150, () => worker(2_000))], [object(21_000)]).failures).toEqual([
      `warm over the 20 ms cap: object http at ${AT} UTC: 21 ms CPU (object, no cold flag), status success, stands for 1`,
    ]);
    // Over the share: 2 of 3 warm invocations.
    expect(evaluateGate([worker(2_000)], [object(10_370), object(11_000)]).failures[0]).toMatch(/^2 of 3 warm invocations over 10 ms/);
  });

  it("a status that says a limit was exceeded fails whatever the CPU", () => {
    expect(evaluateGate([worker(3_000, 0, "exceededCpu")], [object(500, "hibernation", "exceededResources")]).failures).toEqual([
      `limit exceeded: worker fetch at ${AT} UTC: 3 ms CPU (warm), status exceededCpu, stands for 1`,
      `limit exceeded: object hibernation at ${AT} UTC: 0.5 ms CPU (object, no cold flag), status exceededResources, stands for 1`,
    ]);
    // A client that went away is not a limit.
    expect(evaluateGate([worker(3_000, 0, "clientDisconnected")], [object(500)]).failures).toEqual([]);
  });

  it("no rows fails: never pass on missing data", () => {
    expect(evaluateGate([], [object(1_000)]).failures).toEqual([
      "no Worker invocations in the window: is the window right, and is the dataset ingesting?",
    ]);
    expect(evaluateGate([worker(1_000)], []).failures).toEqual(["no Durable Object invocations in the window, though the load drove some"]);
    expect(evaluateGate([worker(1_000)], [], false).failures).toEqual([]);
  });

  it("nearest-rank percentile, each row counted by its sample interval", () => {
    expect(percentileMs([...many(99, () => worker(2_000)), worker(9_000)], 0.99)).toBe(2);
    expect(percentileMs([...many(98, () => worker(2_000)), worker(9_000), worker(9_000)], 0.99)).toBe(9);
    expect(percentileMs([worker(1_000), worker(3_000), worker(5_000)], 0.5)).toBe(3);
    // 1 ms x 1, 3 ms x 1, 5 ms x 4: the median rank (3 of 6) falls in the 5 ms row.
    expect(percentileMs([worker(1_000), worker(3_000), worker(5_000, 0, "success", 4)], 0.5)).toBe(5);
  });
});

describe("cpu gate wait", () => {
  const expected = { worker: 495, object: 365 };
  /** One poll: what each dataset's rows stand for, and how many rows that is. */
  const poll = (wRep: number, wRows: number, oRep: number, oRows: number) => ({
    worker: { represented: wRep, rows: wRows },
    object: { represented: oRep, rows: oRows },
  });

  it("unsampled: done once both datasets reach the load's invocations, before or at the deadline", () => {
    expect(waitDecision([poll(495, 495, 365, 365)], expected, false)).toMatchObject({ action: "done" });
    // Other traffic in the window only adds.
    expect(waitDecision([poll(583, 583, 569, 569)], expected, true)).toMatchObject({ action: "done" });
  });

  it("unsampled: a shortfall keeps waiting whatever the plateau, then fails at the deadline", () => {
    const short = [poll(494, 494, 365, 365), poll(494, 494, 365, 365), poll(494, 494, 365, 365)];
    expect(waitDecision(short, expected, false)).toEqual({ action: "wait" });
    const d = waitDecision(short, expected, true);
    expect(d).toEqual({ action: "fail", reason: expect.stringContaining("Worker: rows stand for 494 of 495 invocations, no sampling observed") });
  });

  it("sampled undercount that plateaus is done (the regression: 490 of 495 never reached it)", () => {
    const flat = poll(490, 264, 365, 365);
    expect(waitDecision([poll(480, 250, 365, 365), flat, flat, flat], expected, false)).toMatchObject({ action: "done" });
    expect(waitDecision([flat, flat, flat], expected, true)).toMatchObject({ action: "done" });
    // Both datasets sampled and short.
    const both = poll(490, 264, 364, 200);
    expect(waitDecision([both, both, both], expected, false)).toMatchObject({ action: "done" });
  });

  it("sampled: one poll without growth is not yet a plateau", () => {
    const flat = poll(490, 264, 365, 365);
    expect(waitDecision([poll(480, 250, 365, 365), flat, flat], expected, false)).toEqual({ action: "wait" });
    expect(waitDecision([flat], expected, false)).toEqual({ action: "wait" });
  });

  it("sampled: rows still growing at the deadline fail", () => {
    const d = waitDecision([poll(400, 200, 365, 365), poll(440, 230, 365, 365), poll(490, 264, 365, 365)], expected, true);
    expect(d).toEqual({ action: "fail", reason: expect.stringContaining("Worker: rows still growing") });
  });

  it("sampled: below 90 % of the expected count fails even on a plateau", () => {
    const low = poll(445, 240, 365, 365);
    expect(waitDecision([low, low, low], expected, false)).toEqual({ action: "wait" });
    const d = waitDecision([low, low, low], expected, true);
    expect(d).toEqual({ action: "fail", reason: expect.stringContaining("Worker: rows stand for 445 of 495 invocations, under 90 %") });
    // Exactly 90 % passes.
    const edge = poll(446, 240, 365, 365);
    expect(waitDecision([edge, edge, edge], expected, false)).toMatchObject({ action: "done" });
  });

  it("a dataset with no rows fails at the deadline", () => {
    const none = poll(0, 0, 0, 0);
    expect(waitDecision([none, none, none], expected, false)).toEqual({ action: "wait" });
    expect(waitDecision([none, none, none], expected, true)).toMatchObject({ action: "fail" });
    const noObject = poll(495, 495, 0, 0);
    expect(waitDecision([noObject, noObject, noObject], expected, true)).toMatchObject({ action: "fail" });
  });

  it("no object load expected: an empty object dataset does not block", () => {
    expect(waitDecision([poll(495, 495, 0, 0)], { worker: 495, object: 0 }, false)).toMatchObject({ action: "done" });
  });
});

describe("check-cpu-budget arguments", () => {
  const script = fileURLToPath(new URL("./check-cpu-budget.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9" },
    });
  const window = ["--since", "2026-12-14T01:21:10.010Z", "--until", "2026-12-14T01:22:59.000Z"];

  it.each([
    ["no window", ["--worker-invocations", "367", "--object-invocations", "230"]],
    ["until before since", ["--since", "2026-12-14T02:00:00Z", "--until", "2026-12-14T01:00:00Z", "--worker-invocations", "367", "--object-invocations", "230"]],
    ["no counts", window],
    ["a fractional count", [...window, "--worker-invocations", "36.7", "--object-invocations", "230"]],
    ["no Worker load", [...window, "--worker-invocations", "0", "--object-invocations", "230"]],
    ["a bad script name", [...window, "--worker-invocations", "367", "--object-invocations", "230", "--script", "x' OR 1=1"]],
  ])("%s exits with a usage error before any query", (_, args) => {
    const result = run(...args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage: node scripts/check-cpu-budget.ts");
    expect(result.stdout).not.toContain("passed");
  });
});
