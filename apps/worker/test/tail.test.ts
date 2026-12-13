import { env } from "cloudflare:workers";
import { PROTOCOL_HEADER, PROTOCOL_VERSION, workspaceObjectName } from "@filigree/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { ROUTE_MARK_PREFIX, dataPoints, type RouteMark, type TraceInput } from "../src/tail/trace";
import type { Env } from "../src/env";
import { workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, createWorkspace, openSocket, signIn, submit } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

/** Spies on console.log and returns the route marks logged so far. */
function captureMarks(): () => RouteMark[] {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  return () =>
    spy.mock.calls
      .map((args) => args[0])
      .filter((m): m is string => typeof m === "string" && m.startsWith(ROUTE_MARK_PREFIX))
      .map((m) => JSON.parse(m.slice(ROUTE_MARK_PREFIX.length)) as RouteMark);
}

/** The marks without their cold/warm flag, after checking every one has it (which one depends on test order). */
function labels(marks: RouteMark[]): Omit<RouteMark, "start">[] {
  return marks.map(({ start, ...rest }) => {
    expect(["cold", "warm"]).toContain(start);
    return rest;
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

const item = (over: Partial<TraceInput> = {}): TraceInput => ({
  event: { request: { method: "GET", url: "https://x.test/api/me", headers: {} } } as unknown as TraceItem["event"],
  eventTimestamp: 1_700_000_000_000,
  logs: [],
  scriptName: "filigree-staging",
  outcome: "ok",
  cpuTime: 3,
  wallTime: 12,
  ...over,
});

const log = (message: unknown[]): TraceLog => ({ timestamp: 0, level: "log", message });

describe("route marks", () => {
  it("nothing is marked without TRACE_ROUTES", async () => {
    const marks = captureMarks();
    const off: Record<string, unknown> = { ...env };
    delete off.TRACE_ROUTES;
    const res = await app.fetch(new Request(`${ORIGIN}/api/health`), off as unknown as Env);
    expect(res.status).toBe(200);
    expect(marks()).toEqual([]);
  });

  it("a Worker request is marked with its matched Hono route pattern", async () => {
    const marks = captureMarks();
    const workspaceId = crypto.randomUUID();
    // Unauthenticated: 401 from requireSession, still marked with the handler's pattern.
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/snapshot?cursor=abc`, { headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } }),
      env,
    );
    expect(res.status).toBe(401);
    await app.fetch(new Request(`${ORIGIN}/api/health`), env);
    await app.fetch(new Request(`${ORIGIN}/api/nope/${workspaceId}`), env);
    expect(labels(marks())).toEqual([
      { route: "GET /api/w/:workspaceId/snapshot" },
      { route: "GET /api/health" },
      { route: "GET /api/*" },
    ]);
  });

  it("workspace object invocations are marked by the object", async () => {
    const owner = uid("owner");
    const marks = captureMarks();
    const ws = await createWorkspace(owner);
    const { cookie } = await signIn(owner);

    const page = await app.fetch(
      new Request(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`, { headers: { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } }),
      env,
    );
    expect(page.status).toBe(200);
    await page.arrayBuffer();

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    await sock.next((m) => m.t === "caught-up");
    const txId = crypto.randomUUID();
    sock.send({
      t: "tx",
      tx: { id: txId, projectId: ws.projectId, ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "t" }] },
    });
    await sock.next((m) => m.t === "ack");
    sock.close();

    // A frame that does not parse, on a second socket (the hub closes it with 1007).
    const bad = await openSocket(ws.workspaceId, cookie);
    bad.sendRaw("not json");
    expect((await bad.closed).code).toBe(1007);

    // Not a UUID, so the transaction is rejected; the mark is written before the parse, so it is still capped.
    const rpcTxId = "x".repeat(100);
    const rpcResult = await submit(workspaceStub(env, ws.workspaceId), { userId: owner, via: null }, {
      id: rpcTxId,
      projectId: ws.projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "rpc" }],
    });
    expect(rpcResult).toMatchObject({ ok: false, code: "invalid" });

    expect(labels(marks())).toEqual(
      expect.arrayContaining([
        { route: "rpc init" },
        { route: "GET /api/w/:workspaceId/snapshot" },
        { route: "object GET /api/w/:workspaceId/snapshot" },
        { route: "GET /api/w/:workspaceId/sync" },
        { route: "object GET /api/w/:workspaceId/sync" },
        { route: "ws hello" },
        { route: "ws tx", txId },
        { route: "ws invalid" },
        // The transaction id is capped at 64 characters.
        { route: "rpc submit", txId: "x".repeat(64) },
      ]),
    );
  });

  // A fresh module instance stands in for a fresh isolate: its module-scope IsolateStart has not been used.
  it("the first request a Worker isolate handles is cold, every later one warm", async () => {
    vi.resetModules();
    const fresh = (await import("../src/app")).app;
    const marks = captureMarks();
    await fresh.fetch(new Request(`${ORIGIN}/api/health`), env);
    await fresh.fetch(new Request(`${ORIGIN}/api/me`), env);
    await fresh.fetch(new Request(`${ORIGIN}/api/health`), env);
    expect(marks()).toEqual([
      { route: "GET /api/health", start: "cold" },
      { route: "GET /api/me", start: "warm" },
      { route: "GET /api/health", start: "warm" },
    ]);
  });

  // The workers pool re-evaluates src/index.ts (so object.ts) for objects created after vi.resetModules(): the
  // object below is the first that fresh module instance serves, as in a fresh isolate.
  it("the first invocation a workspace object isolate handles is cold, every later one warm", async () => {
    vi.resetModules();
    const marks = captureMarks();
    const owner = uid("owner");
    const ws = await createWorkspace(owner);
    const stub = workspaceStub(env, ws.workspaceId);
    await stub.devSyncLog({ txId: crypto.randomUUID() });
    const txId = crypto.randomUUID();
    const result = await submit(stub, { userId: owner, via: null }, {
      id: txId,
      projectId: ws.projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "t" }],
    });
    expect(result.ok).toBe(true);
    expect(marks()).toEqual([
      { route: "rpc init", start: "cold" },
      { route: "rpc devSyncLog", start: "warm" },
      { route: "rpc submit", txId, start: "warm" },
    ]);
  });
});

describe("tail data points", () => {
  it("one point per invocation, labelled by the route mark", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "ws tx", txId: "tx-1" })}`;
    // 7 ms is on the line, not over it: one point only.
    const points = dataPoints(item({ logs: [log(["other line"]), log([mark])], cpuTime: 7, wallTime: 40 }));
    expect(points).toEqual([
      { blobs: ["ws tx", "ok", "tx-1", "warm"], doubles: [7, 40, 1_700_000_000_000], indexes: ["filigree-staging"] },
    ]);
  });

  it("caps the transaction id and falls back to the tail's time", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "ws tx", txId: "y".repeat(500) })}`;
    const [point] = dataPoints(item({ logs: [log([mark])], eventTimestamp: null }), 42);
    expect(point!.blobs![2]).toBe("y".repeat(64));
    expect(point!.doubles![2]).toBe(42);
  });

  it("an invocation over 7 ms also gets an over-line point", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "object GET /api/w/:workspaceId/snapshot" })}`;
    const points = dataPoints(item({ logs: [log([mark])], cpuTime: 8 }));
    const blobs = ["object GET /api/w/:workspaceId/snapshot", "ok", "", "warm"];
    const doubles = [8, 12, 1_700_000_000_000];
    expect(points).toEqual([
      { blobs, doubles, indexes: ["filigree-staging"] },
      { blobs, doubles, indexes: ["over-line"] },
    ]);
  });

  it("an invocation over 10 ms gets over-line and over-budget points", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "GET /api/me", start: "warm" })}`;
    const points = dataPoints(item({ logs: [log([mark])], cpuTime: 12, outcome: "exceededCpu" }));
    const blobs = ["GET /api/me", "exceededCpu", "", "warm"];
    const doubles = [12, 12, 1_700_000_000_000];
    expect(points).toEqual([
      { blobs, doubles, indexes: ["filigree-staging"] },
      { blobs, doubles, indexes: ["over-line"] },
      { blobs, doubles, indexes: ["over-budget"] },
    ]);
  });

  it("the cold/warm flag reaches blob4 on every kind of point", () => {
    const mark = (start: string) => `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "GET /api/me", start })}`;
    // 12 ms: a regular, an over-line and an over-budget point.
    const cold = dataPoints(item({ logs: [log([mark("cold")])], cpuTime: 12 }));
    expect(cold.map((p) => [p.indexes![0], p.blobs![3]])).toEqual([
      ["filigree-staging", "cold"],
      ["over-line", "cold"],
      ["over-budget", "cold"],
    ]);
    const warm = dataPoints(item({ logs: [log([mark("warm")])], cpuTime: 12 }));
    expect(warm.map((p) => p.blobs![3])).toEqual(["warm", "warm", "warm"]);
    // A mark from before the flag, an unknown value and no mark at all are warm.
    const old = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "GET /api/me" })}`;
    expect(dataPoints(item({ logs: [log([old])], cpuTime: 12 })).map((p) => p.blobs![3])).toEqual(["warm", "warm", "warm"]);
    expect(dataPoints(item({ logs: [log([mark("frozen")])] }))[0]!.blobs![3]).toBe("warm");
    expect(dataPoints(item({ cpuTime: 12 })).map((p) => p.blobs![3])).toEqual(["warm", "warm", "warm"]);
  });

  it("an unmarked invocation is labelled from its event", () => {
    const label = (event: unknown) => dataPoints(item({ event: event as TraceItem["event"] }))[0]!.blobs![0];
    expect(label({ rpcMethod: "init" })).toBe("rpc init");
    expect(label({ getWebSocketEvent: { webSocketEventType: "close", code: 1000, wasClean: true } })).toBe("ws close");
    expect(label({ scheduledTime: new Date(0) })).toBe("alarm");
    expect(label({ scheduledTime: 0, cron: "0 3 * * *" })).toBe("scheduled");
    expect(label({ queue: "q", batchSize: 1 })).toBe("queue");
    expect(label({ request: { method: "POST", url: "https://x.test/secret?code=1", headers: {} } })).toBe("POST (unmarked)");
    expect(label(null)).toBe("unknown");
    // A malformed mark is ignored rather than trusted.
    expect(dataPoints(item({ logs: [log([`${ROUTE_MARK_PREFIX}{oops`])] }))[0]!.blobs![0]).toBe("GET (unmarked)");
  });
});
