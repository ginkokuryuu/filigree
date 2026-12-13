import { env } from "cloudflare:workers";
import { workspaceObjectName } from "@filigree/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { ROUTE_MARK_PREFIX, dataPoints, type RouteMark, type TraceInput } from "../src/tail/trace";
import { ORIGIN, createWorkspace, openSocket, signIn } from "./helpers";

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
  it("a Worker request is marked with its matched Hono route pattern", async () => {
    const marks = captureMarks();
    const workspaceId = crypto.randomUUID();
    // Unauthenticated: 401 from requireSession, still marked with the handler's pattern.
    const res = await app.fetch(new Request(`${ORIGIN}/api/w/${workspaceId}/snapshot?cursor=abc`), env);
    expect(res.status).toBe(401);
    await app.fetch(new Request(`${ORIGIN}/api/health`), env);
    await app.fetch(new Request(`${ORIGIN}/api/nope/${workspaceId}`), env);
    expect(marks()).toEqual([
      { route: "GET /api/w/:workspaceId/snapshot" },
      { route: "GET /api/health" },
      { route: "GET /api/*" },
    ]);
  });

  it("workspace object invocations are marked by the object", async () => {
    const owner = uid("owner");
    const ws = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const marks = captureMarks();

    const page = await app.fetch(new Request(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`, { headers: { cookie } }), env);
    expect(page.status).toBe(200);
    await page.arrayBuffer();

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    await sock.next((m) => m.t === "caught-up");
    const txId = crypto.randomUUID();
    sock.send({
      t: "tx",
      tx: { id: txId, projectId: ws.projectId, ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "t" }] },
    });
    await sock.next((m) => m.t === "ack");
    sock.close();

    expect(marks()).toEqual(
      expect.arrayContaining([
        { route: "GET /api/w/:workspaceId/snapshot" },
        { route: "object GET /api/w/:workspaceId/snapshot" },
        { route: "GET /api/w/:workspaceId/sync" },
        { route: "object GET /api/w/:workspaceId/sync" },
        { route: "ws hello" },
        { route: "ws tx", txId },
      ]),
    );
  });
});

describe("tail data points", () => {
  it("one point per invocation, labelled by the route mark", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "ws tx", txId: "tx-1" })}`;
    const points = dataPoints(item({ logs: [log(["other line"]), log([mark])], cpuTime: 10, wallTime: 40 }));
    expect(points).toEqual([
      { blobs: ["ws tx", "ok", "tx-1"], doubles: [10, 40, 1_700_000_000_000], indexes: ["filigree-staging"] },
    ]);
  });

  it("an over-budget invocation also gets a point under its own index", () => {
    const mark = `${ROUTE_MARK_PREFIX}${JSON.stringify({ route: "GET /api/me" })}`;
    const points = dataPoints(item({ logs: [log([mark])], cpuTime: 11, outcome: "exceededCpu" }));
    const blobs = ["GET /api/me", "exceededCpu", ""];
    const doubles = [11, 12, 1_700_000_000_000];
    expect(points).toEqual([
      { blobs, doubles, indexes: ["filigree-staging"] },
      { blobs, doubles, indexes: ["over-budget"] },
    ]);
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
