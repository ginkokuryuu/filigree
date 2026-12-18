import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { evaluateGate, joinMarks, markFromRow, parseMark, parseRouteCounts, waitDecision, warmTally, type Invocation } from "./cpu-gate.ts";
import { eventFromRow, type LogEvent } from "./workers-logs.ts";

const AT = "2026-12-15 05:37:00.441";
let seq = 0;
type Opts = { start?: "cold" | "warm"; outcome?: string; source?: "worker" | "object"; sampleInterval?: number; marked?: boolean; first?: boolean };
/** One invocation on `route` with `cpuMs` floored ms. */
const inv = (route: string, cpuMs: number, o: Opts = {}): Invocation => ({
  requestId: `r${++seq}`,
  at: AT,
  source: o.source ?? (/^[A-Z]+ /.test(route) ? "worker" : "object"),
  eventType: "fetch",
  outcome: o.outcome ?? "ok",
  cpuMs,
  wallMs: 40,
  sampleInterval: o.sampleInterval ?? 1,
  label: route,
  route,
  start: o.start ?? "warm",
  marked: o.marked ?? true,
  first: o.first ?? false,
});
const many = (n: number, make: () => Invocation) => Array.from({ length: n }, make);
const ME = "GET /api/me";
const SNAP = "object GET /api/w/:workspaceId/snapshot";
const MCP = "POST /mcp";
/** A clean window's base: 110 Worker and 110 object invocations at 2 ms. */
const base = () => [...many(110, () => inv(ME, 2)), ...many(110, () => inv(SNAP, 2))];

describe("cpu gate: reading Workers Logs rows", () => {
  it("reads an invocation row; numbers may come back as strings, a missing CPU is NaN (never 0)", () => {
    const row = {
      timestamp: AT,
      requestId: "6a1d",
      sampleInterval: "1",
      cpuMs: "11",
      wallMs: 120,
      model: "durableObject",
      eventType: "fetch",
      outcome: "ok",
      path: "/api/w/REDACTED/snapshot",
      method: "GET",
      entrypoint: "WorkspaceObject",
      rpcMethod: null,
    };
    expect(eventFromRow(row)).toEqual({
      requestId: "6a1d",
      at: AT,
      source: "object",
      eventType: "fetch",
      outcome: "ok",
      cpuMs: 11,
      wallMs: 120,
      sampleInterval: 1,
      label: "object GET /api/w/:id/snapshot",
    });
    const rpc = eventFromRow({ ...row, cpuMs: null, model: "durableObject", eventType: "jsrpc", path: null, method: null, rpcMethod: "reserve", entrypoint: "QuotaObject", outcome: null });
    expect(rpc).toMatchObject({ label: "QuotaObject rpc reserve", outcome: "" });
    expect(rpc.cpuMs).toBeNaN();
    expect(eventFromRow({ ...row, model: "stateless", sampleInterval: undefined })).toMatchObject({ source: "worker", label: "GET /api/w/:id/snapshot" });
  });

  it("parses route marks; anything else is not one, and a mark without start is warm", () => {
    expect(parseMark('filigree.route {"route":"POST /mcp","start":"warm"}')).toEqual({ route: "POST /mcp", start: "warm" });
    expect(parseMark('filigree.route {"route":"rpc submit","txId":"t1","start":"cold"}')).toEqual({ route: "rpc submit", txId: "t1", start: "cold" });
    expect(parseMark("filigree.route not json")).toBeNull();
    expect(parseMark('filigree.route {"start":"warm"}')).toBeNull();
    expect(parseMark("GET https://x/api/me")).toBeNull();
    expect(markFromRow({ requestId: "q", timestamp: AT, message: 'filigree.route {"route":"ws tx"}' })).toEqual({ requestId: "q", source: "worker", at: AT, mark: { route: "ws tx" } });
  });

  it("joins marks to invocations by requestId; an unmarked invocation keeps its path label and counts as warm", () => {
    const ev = (requestId: string, label: string): LogEvent => ({ requestId, at: AT, source: "worker", eventType: "fetch", outcome: "ok", cpuMs: 3, wallMs: 9, sampleInterval: 1, label });
    const { invocations, orphanMarks } = joinMarks(
      [ev("a", "GET /api/w/:id/snapshot"), ev("b", "GET /api/me"), ev("c", "GET /x")],
      [
        { requestId: "a", source: "worker", at: AT, mark: { route: "GET /api/w/:workspaceId/snapshot", start: "cold", first: true } },
        { requestId: "b", source: "worker", at: AT, mark: { route: "rpc submit", txId: "t9" } },
        { requestId: "z", source: "worker", at: AT, mark: { route: "ws tx", start: "warm" } },
      ],
    );
    expect(invocations.map((i) => [i.route, i.start, i.marked, i.first, i.txId])).toEqual([
      ["GET /api/w/:workspaceId/snapshot", "cold", true, true, undefined],
      ["rpc submit", "warm", true, false, "t9"],
      ["GET /x", "warm", false, false, undefined],
    ]);
    expect(orphanMarks.map((m) => m.requestId)).toEqual(["z"]);
  });

  it("joins on requestId and source: a Worker mark never labels an object invocation, whatever the time order", () => {
    const ev = (source: "worker" | "object", at: string): LogEvent => ({ requestId: "same", at, source, eventType: "fetch", outcome: "ok", cpuMs: 3, wallMs: 9, sampleInterval: 1, label: source });
    // The object's mark is logged first, the Worker's event is earlier: pairing by time alone would swap them.
    const { invocations, orphanMarks } = joinMarks(
      [ev("worker", "2026-12-15 05:37:00.100"), ev("object", "2026-12-15 05:37:00.200")],
      [
        { requestId: "same", source: "object", at: "2026-12-15 05:37:00.050", mark: { route: "object GET /api/w/:workspaceId/snapshot", start: "warm" } },
        { requestId: "same", source: "worker", at: "2026-12-15 05:37:00.300", mark: { route: "GET /api/w/:workspaceId/snapshot", start: "cold", first: true } },
      ],
    );
    expect(invocations.map((i) => [i.source, i.route, i.start, i.first])).toEqual([
      ["worker", "GET /api/w/:workspaceId/snapshot", "cold", true],
      ["object", "object GET /api/w/:workspaceId/snapshot", "warm", false],
    ]);
    expect(orphanMarks).toEqual([]);
    expect(markFromRow({ requestId: "q", timestamp: AT, model: "durableObject", message: 'filigree.route {"route":"ws tx"}' })).toMatchObject({ source: "object" });
  });
});

describe("cpu gate: rules", () => {
  it("a clean window passes, with a summary per route", () => {
    // Staging's shape (2026-12-15): cold first calls at 10 to 19 ms, the rest 0 to 6 ms.
    const result = evaluateGate([...base(), inv(ME, 19, { start: "cold" }), inv(SNAP, 6), ...many(3, () => inv("rpc submit", 5))]);
    expect(result.failures).toEqual([]);
    expect(result.routes.map((r) => r.route)).toEqual([ME, SNAP, "rpc submit"]);
    expect(result.routes[0]).toEqual({
      route: ME,
      source: "worker",
      n: 111,
      cold: 1,
      p50Ms: 2,
      p99Ms: 2,
      maxWarmMs: 2,
      maxColdMs: 19,
      unmarked: 0,
      firstCalls: 0,
      lineN: 111,
      over7: 0,
      over10: 0,
      lineGated: true,
      allFirst: false,
      outcomes: "",
    });
    expect(result.routes[2]).toMatchObject({ n: 3, lineGated: false });
    // The cold one is not a warm invocation.
    expect(result.warm).toEqual({ invocations: 224, overLimit: 0, share: 0 });
    expect(result.mcp).toEqual({ n: 0, p50Ms: null, p90Ms: null, maxMs: null, over10: 0 });
  });

  it("floored CPU is compared with >=: 10 counts toward the 10 ms share, 9 does not", () => {
    const at10 = evaluateGate([...many(97, () => inv("GET /a", 2)), inv("GET /a", 10), inv("GET /a", 10)], { expectObjects: false });
    expect(at10.warm).toEqual({ invocations: 99, overLimit: 2, share: 2 / 99 });
    expect(at10.failures).toEqual([expect.stringMatching(/^2 of 99 warm invocations at 10 ms or more \(2\.02 %\), more than 1 %: GET \/a/)]);
    expect(evaluateGate([...many(97, () => inv("GET /a", 2)), inv("GET /a", 9), inv("GET /a", 9)], { expectObjects: false }).failures).toEqual([]);
  });

  it("a rare warm spike at 10 ms or more passes: at most 1 % of warm invocations", () => {
    const result = evaluateGate([...base(), inv("GET /api/w/:workspaceId/files/:attachmentId", 13)]);
    expect(result.failures).toEqual([]);
    expect(result.warm).toEqual({ invocations: 221, overLimit: 1, share: 1 / 221 });
    // Exactly 1 % passes; one more fails.
    expect(evaluateGate([...many(49, () => inv("GET /a", 2)), inv("GET /a", 11), ...many(50, () => inv("rpc a", 1))]).failures).toEqual([]);
    expect(evaluateGate([...many(48, () => inv("GET /a", 2)), inv("GET /a", 11), inv("GET /b", 12), ...many(50, () => inv("rpc a", 1))]).failures).toHaveLength(1);
  });

  it("any warm invocation at 20 ms or more fails, however rare; 19 passes the cap", () => {
    expect(evaluateGate([...base(), inv("GET /a", 19)]).failures).toEqual([]);
    expect(evaluateGate([...base(), inv("GET /a", 20)]).failures).toEqual([
      `warm invocation at the 20 ms cap or more: GET /a (worker fetch, warm) at ${AT} UTC: 20 ms CPU, 40 ms wall, outcome ok`,
    ]);
    // Objects are held to it too.
    expect(evaluateGate([...base(), inv("rpc search", 21)]).failures).toEqual([expect.stringMatching(/^warm invocation at the 20 ms cap or more: rpc search \(object/)]);
  });

  it("a cold invocation passes below the 50 ms cap; at 50 or more it fails; Worker or object", () => {
    expect(evaluateGate([...base(), inv("GET /a", 49, { start: "cold" }), inv("rpc a", 30, { start: "cold" })]).failures).toEqual([]);
    expect(evaluateGate([...base(), inv("rpc a", 50, { start: "cold" })]).failures).toEqual([
      `cold invocation at the 50 ms cap or more: rpc a (object fetch, cold) at ${AT} UTC: 50 ms CPU, 40 ms wall, outcome ok`,
    ]);
  });

  it("an unmarked invocation is held to the warm rules", () => {
    expect(evaluateGate([...base(), inv("GET /x", 25, { marked: false })]).failures).toEqual([
      `warm invocation at the 20 ms cap or more: GET /x (worker fetch, unmarked, held as warm) at ${AT} UTC: 25 ms CPU, 40 ms wall, outcome ok`,
    ]);
  });

  it("per route: a route with 100+ invocations fails when more than 1 % of them are warm at 7 ms or more", () => {
    // 2 of 111 (1.8 %) fails; 1 of 111 passes; colds count in n but not as over the line.
    const two = evaluateGate([...base(), inv(SNAP, 7), inv(SNAP, 8)]);
    expect(two.failures).toEqual([`${SNAP}: 2 of 112 judged invocations (marked, first calls left out) warm at 7 ms or more, more than 1 % (p99 at or above 7 ms)`]);
    expect(evaluateGate([...base(), inv(SNAP, 7)]).failures).toEqual([]);
    expect(evaluateGate([...base(), inv(SNAP, 6), inv(SNAP, 12, { start: "cold" }), inv(SNAP, 15, { start: "cold" })]).failures).toEqual([]);
    // Under 100 invocations the 7 ms rule does not apply: 3 of 50 at 8 ms pass.
    const small = evaluateGate([...base(), ...many(47, () => inv("ws tx", 3)), ...many(3, () => inv("ws tx", 8))]);
    expect(small.failures).toEqual([]);
    expect(small.routes.find((r) => r.route === "ws tx")).toMatchObject({ n: 50, over7: 3, lineGated: false });
  });

  it("first calls of a route are left out of the 7 ms rule, count and share", () => {
    // After a deploy: the route's first call on each of 4 fresh isolates at 7 to 12 ms, one of them cold.
    const firsts = [inv(SNAP, 12, { first: true }), inv(SNAP, 9, { first: true }), inv(SNAP, 7, { first: true }), inv(SNAP, 15, { start: "cold", first: true })];
    const result = evaluateGate([...base(), ...firsts, inv(SNAP, 7)]);
    expect(result.failures).toEqual([]);
    expect(result.routes.find((r) => r.route === SNAP)).toMatchObject({ n: 115, firstCalls: 4, lineN: 111, over7: 1, lineGated: true });
    // The same calls without the flag (a deploy before it, or later calls) are judged: 4 of 112 fails.
    const unflagged = evaluateGate([...base(), inv(SNAP, 12), inv(SNAP, 9), inv(SNAP, 7), inv(SNAP, 15, { start: "cold" }), inv(SNAP, 7)]);
    expect(unflagged.failures).toEqual([`${SNAP}: 4 of 115 judged invocations (marked, first calls left out) warm at 7 ms or more, more than 1 % (p99 at or above 7 ms)`]);
    // Gated on the route's marked calls (104), the share on the judged ones (99): 1 over 7 among 99 fails.
    const small = [...many(98, () => inv(ME, 2)), inv(ME, 8), ...many(5, () => inv(ME, 3, { first: true })), ...many(110, () => inv(SNAP, 2))];
    const smallResult = evaluateGate(small);
    expect(smallResult.routes.find((r) => r.route === ME)).toMatchObject({ n: 104, lineN: 99, lineGated: true });
    expect(smallResult.failures).toEqual([
      `${ME}: 1 of 99 judged invocations (marked, first calls left out) warm at 7 ms or more, more than 1 % (p99 at or above 7 ms)`,
    ]);
  });

  it("at most 5 first calls per route are left out; flagged calls past the cap are judged", () => {
    // 8 flagged first calls at 9 ms: the earliest 5 are left out, the other 3 judged (3 of 113 fails).
    const result = evaluateGate([...base(), ...many(8, () => inv(SNAP, 9, { first: true }))]);
    expect(result.routes.find((r) => r.route === SNAP)).toMatchObject({ n: 118, firstCalls: 5, lineN: 113, over7: 3 });
    expect(result.failures).toEqual([`${SNAP}: 3 of 113 judged invocations (marked, first calls left out) warm at 7 ms or more, more than 1 % (p99 at or above 7 ms)`]);
    // 6 flagged: 1 judged, 1 of 111 passes.
    expect(evaluateGate([...base(), ...many(6, () => inv(SNAP, 9, { first: true }))]).failures).toEqual([]);
  });

  it("a gated route whose every call is flagged first is suspicious, and fails when more than half are at 7 ms or more", () => {
    const route = "GET /api/invites/:token/accept";
    const listed = { routeCounts: new Map([[route, 3]]) };
    const calm = evaluateGate([...base(), ...many(3, () => inv(route, 2, { first: true }))], listed);
    expect(calm.failures).toEqual([]);
    expect(calm.routes.find((r) => r.route === route)).toMatchObject({ allFirst: true, firstCalls: 3, lineN: 0 });
    const slow = evaluateGate([...base(), inv(route, 2, { first: true }), inv(route, 7, { first: true }), inv(route, 12, { first: true, start: "cold" })], listed);
    expect(slow.failures).toEqual([`${route}: suspicious, every one of its 3 calls is flagged first, and 2 of them are at 7 ms or more (more than half)`]);
    // An ungated small route whose calls are all first is not suspicious: its one call is often on a fresh isolate.
    const single = evaluateGate([...base(), inv("POST /api/w/:workspaceId/invites", 9, { first: true })]);
    expect(single.failures).toEqual([]);
    expect(single.routes.find((r) => r.route === "POST /api/w/:workspaceId/invites")).toMatchObject({ allFirst: false, lineGated: false });
  });

  it("unmarked calls are judged by every rule but the per-route one; more than 5 % unmarked fails", () => {
    // 3 unmarked GET /api/me at 8 ms: not counted against the route's 7 ms line (the 110 marked ones are clean).
    const result = evaluateGate([...base(), ...many(3, () => inv(ME, 8, { marked: false }))], { routeCounts: new Map([[ME, 110]]) });
    expect(result.failures).toEqual([]);
    expect(result.unmarked).toBe(3);
    expect(result.routes.find((r) => r.route === ME)).toMatchObject({ n: 113, unmarked: 3, lineN: 110, over7: 0 });
    // But they count for the 10 ms share and the caps.
    expect(evaluateGate([...base(), inv(ME, 20, { marked: false })]).failures).toEqual([
      expect.stringMatching(/^warm invocation at the 20 ms cap or more: GET \/api\/me \(worker fetch, unmarked, held as warm\)/),
    ]);
    // A listed route's unmarked calls do not count as seen: its marks are lost.
    const lost = [...many(100, () => inv(ME, 2)), ...many(10, () => inv(ME, 2, { marked: false })), ...many(200, () => inv(SNAP, 2))];
    expect(evaluateGate(lost, { routeCounts: new Map([[ME, 110]]) }).failures).toEqual([
      `${ME}: the load sent 110, the window has 100 invocations with its mark: route marks lost?`,
    ]);
    // 12 of 232 unmarked (5.17 %) fails; 11 of 231 (4.76 %) passes.
    expect(evaluateGate([...base(), ...many(12, () => inv("GET /x", 1, { marked: false }))]).failures).toEqual([
      "12 of 232 invocations have no route mark (5.17 %), more than 5 %: is route-mark logging (TRACE_ROUTES) broken, or are marks still ingesting?",
    ]);
    expect(evaluateGate([...base(), ...many(11, () => inv("GET /x", 1, { marked: false }))]).failures).toEqual([]);
  });

  it("first calls stay under the 10 ms share, the 20 ms cap, the cold cap and the tripwire", () => {
    expect(evaluateGate([...base(), inv("GET /a", 20, { first: true })]).failures).toEqual([
      `warm invocation at the 20 ms cap or more: GET /a (worker fetch, warm, first call of the route in its isolate) at ${AT} UTC: 20 ms CPU, 40 ms wall, outcome ok`,
    ]);
    expect(evaluateGate([...base(), inv("GET /a", 50, { start: "cold", first: true })]).failures).toEqual([expect.stringMatching(/^cold invocation at the 50 ms cap/)]);
    expect(evaluateGate([...base(), inv("GET /a", 2, { first: true, outcome: "exceededCpu" })]).failures).toEqual([expect.stringMatching(/^limit exceeded on GET \/a/)]);
    const share = evaluateGate([...many(97, () => inv("GET /a", 2)), inv("GET /a", 11, { first: true }), inv("GET /b", 10, { first: true })], { expectObjects: false });
    expect(share.warm).toEqual({ invocations: 99, overLimit: 2, share: 2 / 99 });
    expect(share.failures).toEqual([expect.stringMatching(/^2 of 99 warm invocations at 10 ms or more/)]);
    // /mcp keeps its exception on a first call too.
    expect(evaluateGate([...base(), inv(MCP, 30, { first: true })]).failures).toEqual([]);
  });

  it("a route the load lists is line-gated even under 100 in the window, and fails when its marks are missing", () => {
    const counts = new Map([[ME, 110]]);
    expect(evaluateGate(base(), { routeCounts: counts }).failures).toEqual([]);
    const lost = evaluateGate([...many(90, () => inv(ME, 2)), ...many(110, () => inv(SNAP, 2))], { routeCounts: counts });
    expect(lost.failures).toEqual([`${ME}: the load sent 110, the window has 90 invocations with its mark: route marks lost?`]);
    expect(lost.routes.find((r) => r.route === ME)).toMatchObject({ lineGated: true });
  });

  it("tripwire: any exceededCpu fails on every route, /mcp and objects included, listed by route", () => {
    const result = evaluateGate([
      ...base(),
      inv(MCP, 9, { outcome: "exceededCpu" }),
      inv(MCP, 31, { outcome: "exceededCpu" }),
      inv("rpc search", 3, { outcome: "exceededCpu" }),
      inv("GET /a", 2, { outcome: "exceededMemory" }),
    ]);
    expect(result.failures).toEqual([
      `limit exceeded on GET /a: 1 invocation: GET /a (worker fetch, warm) at ${AT} UTC: 2 ms CPU, 40 ms wall, outcome exceededMemory`,
      `limit exceeded on POST /mcp: 2 invocations: POST /mcp (worker fetch, warm) at ${AT} UTC: 9 ms CPU, 40 ms wall, outcome exceededCpu; ` +
        `POST /mcp (worker fetch, warm) at ${AT} UTC: 31 ms CPU, 40 ms wall, outcome exceededCpu`,
      `limit exceeded on rpc search: 1 invocation: rpc search (object fetch, warm) at ${AT} UTC: 3 ms CPU, 40 ms wall, outcome exceededCpu`,
    ]);
    expect(result.routes.find((r) => r.route === MCP)).toMatchObject({ outcomes: "exceededCpu × 2" });
    // A client that went away is not a limit.
    expect(evaluateGate([...base(), inv("GET /a", 2, { outcome: "canceled" }), inv("GET /b", 2, { outcome: "responseStreamDisconnected" })]).failures).toEqual([]);
  });

  it("/mcp is exempt from the 10 ms share, the 20 ms cap, the 7 ms rule and the cold cap, and has its own line", () => {
    // Staging's 2026-12-15 shape: 25 ms on a fresh instance, 10 on the next, then 3 to 9; here 120 calls so the
    // route would be line-gated, with 20 of them at 7 ms or more and 3 at 10 or more.
    const mcp = [inv(MCP, 25), inv(MCP, 10), inv(MCP, 60, { start: "cold" }), ...many(17, () => inv(MCP, 8)), ...many(100, () => inv(MCP, 4))];
    const result = evaluateGate([...base(), ...mcp]);
    expect(result.failures).toEqual([]);
    expect(result.warm).toEqual({ invocations: 220, overLimit: 0, share: 0 });
    expect(result.mcp).toEqual({ n: 120, p50Ms: 4, p90Ms: 8, maxMs: 60, over10: 3 });
    expect(result.routes.find((r) => r.route === MCP)).toMatchObject({ n: 120, over7: 19, over10: 2, lineGated: false });
    // Only POST /mcp: another method on the path is an ordinary route.
    expect(evaluateGate([...base(), inv("GET /mcp", 21)]).failures).toHaveLength(1);
  });

  it("fails closed on a CPU that is missing, negative or not finite, and leaves it out of the tallies", () => {
    for (const bad of [NaN, Infinity, -1]) {
      const result = evaluateGate([...base(), inv("GET /a", bad)]);
      expect(result.failures).toEqual([expect.stringMatching(/^no readable CPU: GET \/a \(worker fetch, warm\)/)]);
      expect(result.warm.invocations).toBe(220);
      expect(result.routes.find((r) => r.route === "GET /a")).toMatchObject({ n: 1, p50Ms: null, maxWarmMs: null });
    }
    // On /mcp too: the exemption is for its CPU, not for missing data.
    expect(evaluateGate([...base(), inv(MCP, NaN)]).failures).toEqual([expect.stringMatching(/^no readable CPU: POST \/mcp/)]);
  });

  it("fails closed on a missing outcome: the tripwire would be blind to it, /mcp included", () => {
    expect(evaluateGate([...base(), inv("GET /a", 2, { outcome: "" })]).failures).toEqual([
      `no outcome, so the exceeded* tripwire cannot see it: GET /a (worker fetch, warm) at ${AT} UTC: 2 ms CPU, 40 ms wall, outcome (none)`,
    ]);
    const mcp = evaluateGate([...base(), inv(MCP, 4, { outcome: "" })]);
    expect(mcp.failures).toEqual([expect.stringMatching(/^no outcome, so the exceeded\* tripwire cannot see it: POST \/mcp/)]);
    expect(mcp.routes.find((r) => r.route === MCP)).toMatchObject({ outcomes: "(none) × 1" });
  });

  it("the /mcp exemption is exactly POST /mcp: a path under it is judged", () => {
    expect(evaluateGate([...base(), inv("POST /mcp/*", 21)]).failures).toEqual([expect.stringMatching(/^warm invocation at the 20 ms cap or more: POST \/mcp\/\*/)]);
  });

  it("fails closed on sampled rows: the rules need every invocation", () => {
    expect(evaluateGate([...base(), inv("GET /a", 2, { sampleInterval: 4 }), inv("GET /a", 2, { sampleInterval: NaN })]).failures).toEqual([
      "2 rows do not stand for exactly one invocation (sampleInterval 4, NaN): the rules need every invocation; is head sampling below 1?",
    ]);
  });

  it("no rows fails: never pass on missing data", () => {
    expect(evaluateGate(many(3, () => inv("rpc a", 1))).failures).toEqual(["no Worker invocations in the window: is the window right, and is Workers Logs ingesting?"]);
    expect(evaluateGate([inv(ME, 1)]).failures).toEqual(["no Durable Object invocations in the window, though the load drove some"]);
    expect(evaluateGate([inv(ME, 1)], { expectObjects: false }).failures).toEqual([]);
    expect(evaluateGate([]).failures).toHaveLength(2);
  });

  it("warm tally leaves out cold, /mcp and unreadable invocations", () => {
    expect(warmTally([inv("GET /a", 30, { start: "cold" }), inv(MCP, 25), inv("GET /a", NaN), inv("GET /a", 12), inv("GET /a", 2)])).toEqual({
      invocations: 2,
      overLimit: 1,
      share: 0.5,
    });
  });

  it("parses the load's route counts strictly", () => {
    expect(parseRouteCounts('{"GET /api/me":110,"POST /api/auth/sign-out":112}')).toEqual(
      new Map([
        ["GET /api/me", 110],
        ["POST /api/auth/sign-out", 112],
      ]),
    );
    expect(parseRouteCounts("{}")).toEqual(new Map());
    expect(() => parseRouteCounts("nope")).toThrow(/not JSON/);
    expect(() => parseRouteCounts("[1]")).toThrow(/JSON object/);
    expect(() => parseRouteCounts('{"GET /a":99}')).toThrow(/not an integer ≥ 100/);
    expect(() => parseRouteCounts('{"GET /a":"110"}')).toThrow(/not an integer/);
    expect(() => parseRouteCounts('{" ":110}')).toThrow(/empty route/);
  });
});

describe("cpu gate wait", () => {
  const expected = { worker: 495, object: 365 };
  /** One poll: what each source's rows stand for, and how many rows that is. */
  const poll = (wRep: number, wRows: number, oRep: number, oRows: number) => ({
    worker: { represented: wRep, rows: wRows },
    object: { represented: oRep, rows: oRows },
  });

  it("unsampled: done once both sources reach the load's invocations, before or at the deadline", () => {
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
  });

  it("sampled: one poll without growth is not yet a plateau; still growing at the deadline fails", () => {
    const flat = poll(490, 264, 365, 365);
    expect(waitDecision([poll(480, 250, 365, 365), flat, flat], expected, false)).toEqual({ action: "wait" });
    const d = waitDecision([poll(400, 200, 365, 365), poll(440, 230, 365, 365), poll(490, 264, 365, 365)], expected, true);
    expect(d).toEqual({ action: "fail", reason: expect.stringContaining("Worker: rows still growing") });
  });

  it("sampled: below 90 % of the expected count fails even on a plateau", () => {
    const low = poll(445, 240, 365, 365);
    expect(waitDecision([low, low, low], expected, true)).toEqual({ action: "fail", reason: expect.stringContaining("under 90 %") });
    const edge = poll(446, 240, 365, 365);
    expect(waitDecision([edge, edge, edge], expected, false)).toMatchObject({ action: "done" });
  });

  it("a source with no rows fails at the deadline; no object load expected does not block", () => {
    const none = poll(0, 0, 0, 0);
    expect(waitDecision([none, none, none], expected, false)).toEqual({ action: "wait" });
    expect(waitDecision([none, none, none], expected, true)).toMatchObject({ action: "fail" });
    expect(waitDecision([poll(495, 495, 0, 0)], { worker: 495, object: 0 }, false)).toMatchObject({ action: "done" });
  });

  it("waits until route marks reach 95 % of invocation rows when marks are polled (Task 4.2)", () => {
    // 495 + 365 = 860 total rows; 95 % = 817 marks required.
    expect(waitDecision([{ ...poll(495, 495, 365, 365), marks: 800 }], expected, false)).toEqual({ action: "wait" });
    expect(waitDecision([{ ...poll(495, 495, 365, 365), marks: 800 }], expected, true)).toEqual({
      action: "fail",
      reason: expect.stringContaining("route marks: 800 of at least 817"),
    });
    expect(waitDecision([{ ...poll(495, 495, 365, 365), marks: 817 }], expected, false)).toMatchObject({ action: "done" });
  });
});

describe("check-cpu-budget arguments", () => {
  const script = fileURLToPath(new URL("./check-cpu-budget.ts", import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      env: { ...process.env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9" },
    });
  const window = ["--since", "2026-12-15T05:37:00.000Z", "--until", "2026-12-15T05:40:35.000Z"];
  const counts = ["--worker-invocations", "367", "--object-invocations", "230"];

  it.each([
    ["no window", counts],
    ["until before since", ["--since", "2026-12-14T02:00:00Z", "--until", "2026-12-14T01:00:00Z", ...counts]],
    ["no counts", window],
    ["a fractional count", [...window, "--worker-invocations", "36.7", "--object-invocations", "230"]],
    ["no Worker load", [...window, "--worker-invocations", "0", "--object-invocations", "230"]],
    ["a bad script name", [...window, ...counts, "--script", "x' OR 1=1"]],
    ["bad route counts", [...window, ...counts, "--route-counts", '{"GET /api/me":5}']],
  ])("%s exits with a usage error before any query", (_, args) => {
    const result = run(...args);
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Usage: node scripts/check-cpu-budget.ts");
    expect(result.stdout).not.toContain("passed");
  });
});
