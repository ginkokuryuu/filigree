import { env } from "cloudflare:workers";
import { PROTOCOL_HEADER, PROTOCOL_VERSION, workspaceObjectName } from "@filigree/sync";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { ROUTE_MARK_PREFIX, type RouteMark } from "../src/route-mark";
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
