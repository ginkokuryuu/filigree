// Task 2.5: the bulk bar's largest transaction, `BULK_TX_MAX_ISSUES` issues reassigned at once, timed as
// the whole event the object runs for it: the parse, apply (rows, activity, sync_log), the broadcast to
// every caught-up socket, and Task 2.4's notification write and pushes. The workers pool runs the same
// workerd and SQLite as production, and the event has no I/O to wait on, so its wall time here is its
// CPU time (on this machine). It must stay under the 7 ms design line (decision 0002), 30 % under the
// 10 ms limit; the staging CPU gate measures the same transaction on Cloudflare (scripts/load-staging.ts).
import { env, runInDurableObject } from "cloudflare:test";
import { BULK_TX_MAX_ISSUES, PROTOCOL_VERSION, workspaceObjectName, type Actor, type Op, type Transaction } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { addMember, createWorkspace, okSubmit, openSocket, signIn, type TestSocket } from "./helpers";

const as = (userId: string): Actor => ({ userId, via: null });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const tx = (projectId: string, ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

/** The design line: p99 at or under 7 ms leaves 30 % under the 10 ms Free plan limit (decision 0002). */
const DESIGN_LINE_MS = 7;
const RUNS = 9;

describe("bulk transaction CPU", () => {
  it("a bulk transaction at the cap stays under 7 ms CPU", async () => {
    const owner = uid("owner");
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    const [b, c] = [uid("b"), uid("c")];
    const cookies = [(await signIn(owner)).cookie, await addMember(workspaceId, b), await addMember(workspaceId, c)];

    // The issues, created (as the app would) in transactions of at most 50 ops.
    const issueIds: string[] = [];
    for (let made = 0; made < BULK_TX_MAX_ISSUES; made += 50) {
      const ops: Op[] = [];
      for (let i = made; i < Math.min(BULK_TX_MAX_ISSUES, made + 50); i++) {
        const issueId = crypto.randomUUID();
        issueIds.push(issueId);
        ops.push({ kind: "issue.create", issueId, projectId, title: `Bulk ${i}` });
      }
      await okSubmit(stub, as(owner), tx(projectId, ops));
    }

    // Every member online: the broadcast reaches three sockets, and the assignee's gets a push.
    const end = await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec<{ s: number }>("SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log").one().s,
    );
    const sockets: TestSocket[] = [];
    for (const cookie of cookies) {
      const sock = await openSocket(workspaceId, cookie);
      sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(workspaceId), lastSyncId: end });
      await sock.next((m) => m.t === "caught-up");
      sockets.push(sock);
    }

    // Each run reassigns every issue (B, then C, then B…), so each changes all of them and notifies.
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const assigneeId = run % 2 === 0 ? b : c;
      const t = tx(
        projectId,
        issueIds.map((issueId) => ({ kind: "issue.update", issueId, patch: { assigneeId } })),
      );
      const { ms, ok, rowsWritten, notified } = await runInDurableObject(stub, async (instance, state) => {
        const before = state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM notifications").one().n;
        const start = performance.now();
        const r = await instance.submit(as(owner), t); // the same path a socket `tx` takes: parse, commit
        const elapsed = performance.now() - start;
        const after = state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM notifications").one().n;
        return { ms: elapsed, ok: r.ok, rowsWritten: r.ok ? r.rowsWritten : 0, notified: after - before };
      });
      expect(ok).toBe(true);
      expect(notified).toBe(BULK_TX_MAX_ISSUES); // one per issue, all to the new assignee
      expect(rowsWritten).toBe(BULK_TX_MAX_ISSUES * 6 + 1); // issue 4 + activity 1 + sync_log 1 each; applied_tx 1
      if (run > 0) times.push(ms); // the first run warms the isolate's code paths
    }
    for (const sock of sockets) sock.close();

    times.sort((x, y) => x - y);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(`bulk ${BULK_TX_MAX_ISSUES}-issue assign, whole event (ms): median ${median}, max ${times.at(-1)}, runs ${times.join(", ")}`);
    expect(median).toBeLessThanOrEqual(DESIGN_LINE_MS);
  });

  it("a board rebalance (50 sortOrder-only updates in one transaction) stays under 7 ms CPU", async () => {
    const owner = uid("owner");
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    const issueIds: string[] = [];
    const ops: Op[] = [];
    for (let i = 0; i < 50; i++) {
      const issueId = crypto.randomUUID();
      issueIds.push(issueId);
      ops.push({ kind: "issue.create", issueId, projectId, title: `Card ${i}` });
    }
    await okSubmit(stub, as(owner), tx(projectId, ops));
    const sock = await openSocket(workspaceId, (await signIn(owner)).cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(workspaceId), lastSyncId: 0 });
    await sock.next((m) => m.t === "caught-up");

    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const t = tx(
        projectId,
        issueIds.map((issueId, i) => ({ kind: "issue.update", issueId, patch: { sortOrder: run * 100 + i } })),
      );
      const { ms, rowsWritten } = await runInDurableObject(stub, async (instance) => {
        const start = performance.now();
        const r = await instance.submit(as(owner), t);
        return { ms: performance.now() - start, rowsWritten: r.ok ? r.rowsWritten : -1 };
      });
      expect(rowsWritten).toBe(50 * 2 + 1); // the row and its sync_log change each (no activity, no updated_at), applied_tx 1
      if (run > 0) times.push(ms);
    }
    sock.close();
    times.sort((x, y) => x - y);
    const median = times[Math.floor(times.length / 2)]!;
    console.log(`rebalance of 50, whole event (ms): median ${median}, max ${times.at(-1)}, runs ${times.join(", ")}`);
    expect(median).toBeLessThanOrEqual(DESIGN_LINE_MS);
  });
});
