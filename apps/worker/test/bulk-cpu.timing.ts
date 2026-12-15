// Task 2.5: the bulk bar's largest transaction (`BULK_TX_MAX_ISSUES` issues) and the board's largest
// (a 50-issue rebalance), each timed as the whole event the object runs for it: the parse, apply (rows,
// activity, sync_log), the broadcast to every caught-up socket, and Task 2.4's notification write and
// pushes. The workers pool runs workerd and SQLite, and the event has no I/O to wait on, so its wall time
// here is its CPU time on this machine (the clock is checked to move). Of 9 timed runs after a warm-up,
// the 8th fastest must be at or under the 7 ms design line (decision 0002: p99 ≤ 7 ms, 30 % under the
// 10 ms limit; at 9 runs the 8th is the closest estimate that one noisy run does not fail). The staging
// CPU gate measures the bulk assign on Cloudflare (scripts/load-staging.ts).
import { env, runInDurableObject } from "cloudflare:test";
import {
  BULK_TX_MAX_ISSUES,
  ISSUE_INDEXED_MAX_BYTES,
  PROTOCOL_VERSION,
  TX_MAX_CREATES,
  TX_MAX_INDEXED_BYTES,
  TX_MAX_INDEXED_BYTES_SEVERAL,
  TX_MAX_OPS,
  utf8Length,
  workspaceObjectName,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import type { WorkspaceObject } from "../src/workspace/object";
import { addMember, createWorkspace, okSubmit, openSocket, signIn, type Stub, type TestSocket } from "./helpers";

const as = (userId: string): Actor => ({ userId, via: null });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const tx = (projectId: string, ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

const DESIGN_LINE_MS = 7;
const RUNS = 9;

interface Run {
  ms: number;
  rowsWritten: number;
  notified: number;
}

/** One transaction submitted inside the object (the path a socket `tx` takes), timed, with what it wrote. */
async function timed(stub: Stub, actor: Actor, t: Transaction): Promise<Run> {
  return runInDurableObject(stub, async (instance, state) => {
    const count = () => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM notifications").one().n;
    const before = count();
    const start = performance.now();
    const r = await (instance as WorkspaceObject).submit(actor, t);
    const ms = performance.now() - start;
    if (!r.ok) throw new Error(`rejected: ${r.code} ${r.message}`);
    return { ms, rowsWritten: r.rowsWritten, notified: count() - before };
  });
}

/** The 8th fastest of 9 runs (warm-up dropped) is at or under the design line; the clock moved. */
function expectUnderLine(times: number[]): void {
  const sorted = [...times].sort((x, y) => x - y);
  const runs = `runs (ms): ${sorted.join(", ")}`;
  expect(sorted, runs).toHaveLength(RUNS);
  // A frozen clock (as production workerd keeps between I/O) would pass any line at 0 ms.
  expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
  expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(DESIGN_LINE_MS);
}

/** A workspace with `n` issues created by `creator`, and every member's socket caught up. */
async function workspaceWith(n: number) {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const stub = workspaceStub(env, workspaceId);
  const [b, c] = [uid("b"), uid("c")];
  const cookies = [(await signIn(owner)).cookie, await addMember(workspaceId, b), await addMember(workspaceId, c)];
  return { owner, b, c, workspaceId, projectId, stub, cookies, n };
}

async function createIssues(stub: Stub, creator: string, projectId: string, n: number, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}) {
  const ids: string[] = [];
  for (let made = 0; made < n; made += TX_MAX_CREATES) {
    const ops: Op[] = [];
    for (let i = made; i < Math.min(n, made + TX_MAX_CREATES); i++) {
      const issueId = crypto.randomUUID();
      ids.push(issueId);
      ops.push({ kind: "issue.create", issueId, projectId, title: `Bulk ${i}`, ...extra });
    }
    await okSubmit(stub, as(creator), tx(projectId, ops));
  }
  return ids;
}

async function connectAll(stub: Stub, workspaceId: string, cookies: string[]): Promise<TestSocket[]> {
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
  return sockets;
}

// Wall time counts CPU this event did not get: beside the other projects a run came out about twice as slow
// (8th of 9 at 8–9 ms, 4–5 ms alone). So this file is named *.timing.ts and runs as the root config's
// `worker-cpu` project, in a group of its own after every other project (`sequence.groupOrder`), and a test
// that still misses the line (a busy machine) is tried again, up to twice, rather than widening the line.
describe("bulk transaction CPU", { retry: 2 }, () => {
  it("a bulk transaction at the cap stays under 7 ms CPU", async () => {
    const w = await workspaceWith(BULK_TX_MAX_ISSUES);
    const issueIds = await createIssues(w.stub, w.owner, w.projectId, BULK_TX_MAX_ISSUES);
    const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);

    // Each run reassigns every issue (B, then C, then B…), so each changes all of them and notifies.
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const assigneeId = run % 2 === 0 ? w.b : w.c;
      const r = await timed(w.stub, as(w.owner), tx(w.projectId, issueIds.map((issueId) => ({ kind: "issue.update", issueId, patch: { assigneeId } }))));
      expect(r.notified).toBe(BULK_TX_MAX_ISSUES); // one per issue, all to the new assignee
      expect(r.rowsWritten).toBe(BULK_TX_MAX_ISSUES * 6 + 1); // issue 4 + activity 1 + sync_log 1 each; applied_tx 1
      if (run > 0) times.push(r.ms); // the first run warms the isolate's code paths
    }
    for (const sock of sockets) sock.close();
    expectUnderLine(times);
  });

  it("a bulk state change at the cap, notifying two people per issue, stays under 7 ms CPU", async () => {
    // The op that notifies the most: a state change tells the assignee and the creator (Task 2.4). C created
    // the issues and B is assigned, so the owner's change writes and pushes 2 notifications per issue.
    const w = await workspaceWith(BULK_TX_MAX_ISSUES);
    const issueIds = await createIssues(w.stub, w.c, w.projectId, BULK_TX_MAX_ISSUES, { assigneeId: w.b });
    const states = await runInDurableObject(w.stub, (_i, state) =>
      state.storage.sql
        .exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? ORDER BY position", w.projectId)
        .toArray()
        .map((s) => s.id),
    );
    const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const stateId = states[run % 2 === 0 ? 2 : 3]!;
      const r = await timed(w.stub, as(w.owner), tx(w.projectId, issueIds.map((issueId) => ({ kind: "issue.update", issueId, patch: { stateId } }))));
      expect(r.notified).toBe(BULK_TX_MAX_ISSUES * 2);
      if (run > 0) times.push(r.ms);
    }
    for (const sock of sockets) sock.close();
    expectUnderLine(times);
  });

  it("a board rebalance (50 sortOrder-only updates in one transaction) stays under 7 ms CPU", async () => {
    const w = await workspaceWith(50);
    const issueIds = await createIssues(w.stub, w.owner, w.projectId, 50);
    const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const r = await timed(
        w.stub,
        as(w.owner),
        tx(w.projectId, issueIds.map((issueId, i) => ({ kind: "issue.update", issueId, patch: { sortOrder: run * 100 + i } }))),
      );
      expect(r.rowsWritten).toBe(50 * 2 + 1); // the row and its sync_log change each (no activity, no updated_at), applied_tx 1
      expect(r.notified).toBe(0);
      if (run > 0) times.push(r.ms);
    }
    for (const sock of sockets) sock.close();
    expectUnderLine(times);
  });

  it("a create at the cap (TX_MAX_CREATES issue.create, the MCP create_issue path) stays under 7 ms CPU", async () => {
    // Task 3.10: each created issue also runs the FTS5 insert trigger, so creates have their own cap (`TX_MAX_CREATES`,
    // fix round 1). Each with a title and a short description, and assigned to B, so the event includes one
    // notification per issue. Measured before the cap: 20 creates 8-9 ms (8th of 9), over the line; 10 creates 5-6 ms.
    const w = await workspaceWith(TX_MAX_CREATES);
    const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const ops: Op[] = Array.from({ length: TX_MAX_CREATES }, (_, i) => ({
        kind: "issue.create",
        issueId: crypto.randomUUID(),
        projectId: w.projectId,
        title: `Agent-filed issue ${run}.${i}: improve the import of large workspaces`,
        description: "Steps to reproduce, expected and actual behaviour, and a few notes on the cause. ".repeat(6),
        assigneeId: w.b,
      }));
      const r = await timed(w.stub, as(w.owner), tx(w.projectId, ops));
      expect(r.notified).toBe(TX_MAX_CREATES);
      if (run > 0) times.push(r.ms);
    }
    for (const sock of sockets) sock.close();
    expectUnderLine(times);
  });

  // Final review A-I2: FTS5 work grows with the text indexed (the v9 triggers tokenize every new document, and an update's
  // old one again), so text has its own caps. The text is random words, a new FTS5 term each, the costliest measured:
  // a run of a dozen common words took half the time. Each run writes new text, so every run indexes and deletes as much.
  // The cap is in bytes and cannot tell scripts apart, so both cases run with ASCII words and with words of 2-byte letters
  // (about three times the CPU per byte, re-review of the fix wave): the cap is set for the costlier.
  for (const letters of ["ascii", "wide"] as const) {
    it(`several ops at TX_MAX_INDEXED_BYTES_SEVERAL (TX_MAX_CREATES creates sharing it, ${letters} text) stay under 7 ms CPU`, async () => {
      // As the create at the cap above, each assigned (one notification each), with the text cap shared among them.
      const w = await workspaceWith(TX_MAX_CREATES);
      const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
      const times: number[] = [];
      for (let run = 0; run < RUNS + 1; run++) {
        const ops = Array.from({ length: TX_MAX_CREATES }, (_, i): Op => ({
          kind: "issue.create",
          issueId: crypto.randomUUID(),
          projectId: w.projectId,
          title: `T${run}.${i}`,
          description: randomText(TX_MAX_INDEXED_BYTES_SEVERAL / TX_MAX_CREATES - utf8Length(`T${run}.${i}`), letters),
          assigneeId: w.b,
        }));
        const r = await timed(w.stub, as(w.owner), tx(w.projectId, ops));
        expect(r.notified).toBe(TX_MAX_CREATES);
        if (run > 0) times.push(r.ms);
      }
      for (const sock of sockets) sock.close();
      expectUnderLine(times);
    });

    it(`TX_MAX_OPS description updates indexing TX_MAX_INDEXED_BYTES_SEVERAL (old text and new, ${letters} text) stay under 7 ms CPU`, async () => {
      const w = await workspaceWith(TX_MAX_OPS);
      const share = TX_MAX_INDEXED_BYTES_SEVERAL / TX_MAX_OPS / 2; // each issue's old document and its new one
      const ids = await createIssues(w.stub, w.owner, w.projectId, TX_MAX_OPS, { title: "x", description: randomText(share - 1, letters) });
      const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
      const times: number[] = [];
      for (let run = 0; run < RUNS + 1; run++) {
        const r = await timed(w.stub, as(w.owner), tx(w.projectId, ids.map((issueId): Op => ({ kind: "issue.update", issueId, patch: { description: randomText(share - 1, letters) } }))));
        if (run > 0) times.push(r.ms);
      }
      for (const sock of sockets) sock.close();
      expectUnderLine(times);
    });
  }

  it("one op at TX_MAX_INDEXED_BYTES (an ISSUE_INDEXED_MAX_BYTES description replaced by another) stays under 7 ms CPU", async () => {
    // 2-byte letters (Latin-1 Supplement): unicode61 with remove_diacritics folds each, about three times the CPU of
    // ASCII per byte. One op alone: the web app sends every text edit as a transaction of its own.
    const w = await workspaceWith(1);
    const size = ISSUE_INDEXED_MAX_BYTES - 1; // the title "x" is the other byte
    const [issueId] = await createIssues(w.stub, w.owner, w.projectId, 1, { title: "x", description: randomText(size, "wide") });
    const sockets = await connectAll(w.stub, w.workspaceId, w.cookies);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const description = randomText(size, "wide");
      expect(2 * (utf8Length("x") + utf8Length(description))).toBe(TX_MAX_INDEXED_BYTES); // the old document and the new
      const r = await timed(w.stub, as(w.owner), tx(w.projectId, [{ kind: "issue.update", issueId: issueId!, patch: { description } }]));
      if (run > 0) times.push(r.ms);
    }
    for (const sock of sockets) sock.close();
    expectUnderLine(times);
  });
});

let seed = 1;
/**
 * Exactly `bytes` bytes (UTF-8) of random words of 4 to 10 letters, each almost surely a new FTS5 term: `ascii` a-z,
 * `wide` 2-byte letters (U+00E0 to U+00FA; `bytes` even). Seeded, so every run of the file writes the same sequence.
 */
function randomText(bytes: number, letters: "ascii" | "wide"): string {
  const next = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff), seed / 0x7fffffff);
  const [base, width] = letters === "ascii" ? [97, 1] : [0xe0, 2];
  let out = "";
  let size = 0;
  while (size < bytes) {
    let word = "";
    for (let n = 4 + Math.floor(next() * 7); n > 0 && size + width <= bytes; n--, size += width) word += String.fromCharCode(base + Math.floor(next() * 26));
    out += word;
    if (size < bytes) {
      out += " ";
      size += 1;
    }
  }
  return out;
}
