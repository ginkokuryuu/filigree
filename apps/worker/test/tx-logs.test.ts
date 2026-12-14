// Every log line the Worker or the workspace object writes for a sync transaction names it (Task 2.9), so
// scripts/trace-tx.ts finds them all in Workers Logs by its id.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PROTOCOL_VERSION, workspaceObjectName, type Actor, type Op, type Transaction } from "@filigree/sync";
import { afterEach, expect, it, vi } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { ROUTE_MARK_PREFIX, type RouteMark } from "../src/route-mark";
import { workspaceStub } from "../src/workspace/cross-project";
import { Hub } from "../src/workspace/hub";
import { ORIGIN, addMember, createWorkspace, openSocket, signIn, submit } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

afterEach(() => {
  vi.restoreAllMocks();
});

/** Every console.log, .warn and .error call from now on, its arguments as one line of text. */
function captureLines(): () => string[] {
  const calls: unknown[][] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void calls.push(args));
  }
  const text = (a: unknown): string => (typeof a === "string" ? a : a instanceof Error ? `${a.name}: ${a.message}` : JSON.stringify(a));
  const lines = () => calls.map((args) => args.map(text).join(" "));
  return () => {
    const all = lines();
    calls.length = 0;
    return all;
  };
}

/** The lines about a transaction: every line but route marks of other invocations (which carry no transaction). */
function txLines(lines: string[]): string[] {
  return lines.filter((line) => {
    if (!line.startsWith(ROUTE_MARK_PREFIX)) return true;
    const mark = JSON.parse(line.slice(ROUTE_MARK_PREFIX.length)) as RouteMark;
    return mark.route === "ws tx" || mark.route === "rpc submit";
  });
}

function expectAllCarry(lines: string[], txId: string, about: string): void {
  const relevant = txLines(lines);
  expect(relevant.some((l) => l.includes(about)), `a line about "${about}" in ${JSON.stringify(lines)}`).toBe(true);
  for (const line of relevant) expect(line, "every line names the transaction").toContain(txId);
}

it("sync log lines carry txId", async () => {
  const owner = uid("owner");
  const ws = await createWorkspace(owner);
  const { cookie } = await signIn(owner);
  const stub = workspaceStub(env, ws.workspaceId);
  const b = uid("b");
  await addMember(ws.workspaceId, b, "admin");
  const take = captureLines();
  const sock = await openSocket(ws.workspaceId, cookie);
  sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
  await sock.next((m) => m.t === "caught-up");
  take();

  // The broadcast fails after the commit (socket path).
  const broadcast = vi.spyOn(Hub.prototype as unknown as { broadcast: () => void }, "broadcast").mockImplementation(() => {
    throw new Error("broadcast down");
  });
  const t1 = tx(ws.projectId, { kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "a" });
  sock.send({ t: "tx", tx: t1 });
  await sock.next((m) => m.t === "ack");
  expectAllCarry(take(), t1.id, "broadcasting a commit failed");
  broadcast.mockRestore();

  // Refreshing visibility after a mirrored write fails (submit path).
  const mirror = vi.spyOn(Hub.prototype, "onMirrorChanged").mockImplementation(() => {
    throw new Error("refresh down");
  });
  const t2 = tx(null, { kind: "project.update", projectId: ws.projectId, patch: { name: "Renamed" } });
  expect((await submit(stub, as(owner), t2)).ok).toBe(true);
  expectAllCarry(take(), t2.id, "refreshing visibility after a commit failed");
  mirror.mockRestore();

  // Writing the notifications fails.
  await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("ALTER TABLE notifications RENAME TO notifications_away"));
  const issueId = crypto.randomUUID();
  const t3 = tx(ws.projectId, { kind: "issue.create", issueId, projectId: ws.projectId, title: "n", assigneeId: b });
  expect((await submit(stub, as(owner), t3)).ok).toBe(true);
  expectAllCarry(take(), t3.id, "writing notifications after a commit failed");
  await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("ALTER TABLE notifications_away RENAME TO notifications"));

  // Revoking a demoted member's invite links fails (after the commit, in D1).
  const restoreDb = await runInDurableObject(stub, (instance) => {
    const holder = instance as unknown as { env: Env };
    const real = holder.env;
    const failing = { prepare: (q: string) => real.DB.prepare(q), batch: () => Promise.reject(new Error("D1 down")) };
    holder.env = { ...real, DB: failing as unknown as D1Database };
    return () => (holder.env = real);
  });
  const t4 = tx(null, { kind: "member.setRole", userId: b, role: "member" });
  expect((await submit(stub, as(owner), t4)).ok).toBe(true);
  let lines: string[] = [];
  await vi.waitFor(() => {
    lines.push(...take());
    expect(lines.some((l) => l.includes("revoking a demoted member's invites failed"))).toBe(true);
  });
  expectAllCarry(lines, t4.id, "revoking a demoted member's invites failed");
  await runInDurableObject(stub, () => restoreDb());

  // Applying fails outright (a project without its counter row).
  await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("DELETE FROM counters WHERE project_id = ?", ws.projectId));
  const t5 = tx(ws.projectId, { kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "x" });
  expect(await submit(stub, as(owner), t5)).toMatchObject({ ok: false, code: "internal" });
  expectAllCarry(take(), t5.id, "applying a transaction failed");

  // The Worker's own line: a member removal whose submit threw names the transaction the route built.
  const c = uid("c");
  await addMember(ws.workspaceId, c, "member");
  take();
  let removalTx = "";
  // The answer is lost on its way back (the stub, not the object, throws: no uncaught error in the object).
  const real = env.WORKSPACE;
  const losing = {
    getByName: (name: string) => {
      const stub = real.getByName(name);
      return {
        checkRemoval: (actor: string, target: string) => stub.checkRemoval(actor, target),
        memberRole: (userId: string) => stub.memberRole(userId),
        submit: (_actor: Actor, t: Transaction) => {
          removalTx = t.id;
          return Promise.reject(new Error("answer lost"));
        },
      };
    },
  };
  const request = new Request(`${ORIGIN}/api/w/${ws.workspaceId}/members/${c}`, { method: "DELETE", headers: { cookie, origin: ORIGIN } });
  expect((await app.fetch(request, { ...env, WORKSPACE: losing } as unknown as Env)).status).toBe(500);
  expect(removalTx).not.toBe("");
  lines = take();
  expectAllCarry(
    lines.filter((l) => l.includes("filigree:")),
    removalTx,
    "member removal failed",
  );
  sock.close();
});
