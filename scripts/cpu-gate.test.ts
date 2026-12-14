import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateGate, invocationFromRow, isCold, percentileMs, waitDecision, type Invocation } from "./cpu-gate.ts";

const AT = "2026-12-14 01:21:32";
const worker = (cpuUs: number, startupUs = 0, status = "success", weight = 1): Invocation => ({ source: "worker", at: AT, type: "fetch", status, cpuUs, startupUs, weight });
const object = (cpuUs: number, type = "http", status = "success"): Invocation => ({ source: "object", at: AT, type, status, cpuUs, startupUs: null, weight: 1 });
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
      { source: "object", type: "http", rows: 1, invocations: 1, cold: 0, p50Ms: 5.57, p99Ms: 5.57, maxWarmMs: 5.57, maxColdMs: null },
      { source: "object", type: "jsrpc", rows: 20, invocations: 20, cold: 0, p50Ms: 1.4, p99Ms: 1.4, maxWarmMs: 1.4, maxColdMs: null },
      { source: "worker", type: "fetch", rows: 101, invocations: 119, cold: 1, p50Ms: 2.3, p99Ms: 8.87, maxWarmMs: 8.87, maxColdMs: 14.83 },
    ]);
  });

  it("a warm Worker invocation over 10 ms fails; exactly 10 ms passes", () => {
    expect(evaluateGate([worker(10_000)], [object(1_000)]).failures).toEqual([]);
    expect(evaluateGate([worker(10_001)], [object(1_000)]).failures).toEqual([
      `over the 10 ms limit: worker fetch at ${AT} UTC: 10 ms CPU (warm), status success`,
    ]);
  });

  it("a cold Worker invocation passes up to the 50 ms cap; over it, it fails", () => {
    expect(evaluateGate([worker(49_000, 40_000)], [object(1_000)]).failures).toEqual([]);
    expect(evaluateGate([worker(50_500, 40_000)], [object(1_000)]).failures).toEqual([
      `cold start over the 50 ms cap: worker fetch at ${AT} UTC: 50.5 ms CPU (cold, startup 40 ms), status success`,
    ]);
  });

  it("an object invocation has no cold flag, so over 10 ms always fails", () => {
    expect(evaluateGate([worker(2_000)], [object(10_370)]).failures).toEqual([
      `over the 10 ms limit: object http at ${AT} UTC: 10.37 ms CPU (object, no cold flag), status success`,
    ]);
  });

  it("a status that says a limit was exceeded fails whatever the CPU", () => {
    expect(evaluateGate([worker(3_000, 0, "exceededCpu")], [object(500, "hibernation", "exceededResources")]).failures).toEqual([
      `limit exceeded: worker fetch at ${AT} UTC: 3 ms CPU (warm), status exceededCpu`,
      `limit exceeded: object hibernation at ${AT} UTC: 0.5 ms CPU (object, no cold flag), status exceededResources`,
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
  const expected = { worker: 367, object: 230 };

  it("done once both datasets' rows stand for at least the load's invocations, before or at the deadline", () => {
    expect(waitDecision({ worker: 367, object: 230 }, expected, false)).toMatchObject({ action: "done" });
    // Other traffic in the window only adds.
    expect(waitDecision({ worker: 583, object: 569 }, expected, true)).toMatchObject({ action: "done" });
  });

  it("a shortfall keeps waiting, then fails at the deadline: the missing rows could be the ones over the limit", () => {
    expect(waitDecision({ worker: 366, object: 230 }, expected, false)).toEqual({ action: "wait" });
    expect(waitDecision({ worker: 367, object: 0 }, expected, false)).toEqual({ action: "wait" });
    const d = waitDecision({ worker: 366, object: 230 }, expected, true);
    expect(d).toEqual({ action: "fail", reason: "gave up waiting: rows stand for 366 of 367 Worker and 230 of 230 object invocations" });
  });

  it("zero rows fails at the deadline", () => {
    expect(waitDecision({ worker: 0, object: 0 }, expected, true)).toMatchObject({ action: "fail" });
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
