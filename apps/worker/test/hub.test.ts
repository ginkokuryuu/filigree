import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Role } from "@filigree/domain";
import {
  CATCHUP_BATCH,
  CHANGES_MAX_BYTES,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  PROTOCOL_VERSION,
  TX_MAX_BYTES,
  TX_MAX_CREATES,
  transaction,
  workspaceObjectName,
  type Actor,
  type Change,
  type ChangesMessage,
  type Op,
  type ServerMessage,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it, vi } from "vitest";
import type { MirrorRow } from "../src/workspace/apply";
import { workspaceStub } from "../src/workspace/cross-project";
import type { WorkspaceObject } from "../src/workspace/object";
import {
  createWorkspace,
  ensureUser,
  okSubmit,
  submit,
  openSocket,
  signIn,
  syncUpgrade,
  type Stub,
  type TestSocket,
} from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

type Ws = { workspaceId: string; object: string; projectId: string; owner: string; ownerCookie: string; stub: Stub };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const { cookie } = await signIn(owner);
  return {
    workspaceId,
    object: workspaceObjectName(workspaceId),
    projectId,
    owner,
    ownerCookie: cookie,
    stub: workspaceStub(env, workspaceId),
  };
}

/** A workspace member: D1 directory row plus the object's `members` row (no sync_log). Returns their cookie. */
async function addMember(ws: Ws, userId: string, role: Role = "member"): Promise<string> {
  await ensureUser(userId);
  await env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)")
    .bind(ws.workspaceId, userId)
    .run();
  await runInDurableObject(ws.stub, (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, NULL, 0)",
      userId,
      role,
      userId,
    );
  });
  return (await signIn(userId)).cookie;
}

/** A private project with one unstarted state and the given project members (no sync_log). */
async function addPrivateProject(ws: Ws, key: string, memberIds: string[] = []): Promise<string> {
  const projectId = crypto.randomUUID();
  await runInDurableObject(ws.stub, (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES (?, ?, ?, 'private', 0, NULL)",
      projectId,
      key,
      key,
    );
    sql.exec("INSERT INTO counters (project_id, issue_counter) VALUES (?, 0)", projectId);
    sql.exec(
      "INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, 'Todo', 'unstarted', 0)",
      crypto.randomUUID(),
      projectId,
    );
    for (const userId of memberIds) {
      sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", projectId, userId);
    }
  });
  return projectId;
}

/** Writes rows in the object, then reports them to `onMirrorChanged`, as workspace-scope apply will (2.1). */
async function mirror(ws: Ws, write: (sql: SqlStorage) => void, rows: MirrorRow[]): Promise<void> {
  await runInDurableObject<WorkspaceObject, void>(ws.stub, (instance, state) => {
    write(state.storage.sql);
    instance.onMirrorChanged(rows);
  });
}

async function current(ws: Ws): Promise<number> {
  return runInDurableObject(
    ws.stub,
    (_instance, state) =>
      state.storage.sql.exec<{ c: number }>("SELECT COALESCE(MAX(sync_id), 0) AS c FROM sync_log").one().c,
  );
}

const createOp = (projectId: string, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}): Op => ({
  kind: "issue.create",
  issueId: crypto.randomUUID(),
  projectId,
  title: "An issue",
  ...extra,
});
const tx = (projectId: string, ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });
const issueIds = (t: Transaction) => t.ops.map((o) => (o as Extract<Op, { kind: "issue.create" }>).issueId);

/** Creates `n` issues in `projectId` through the submit RPC, `TX_MAX_CREATES` per transaction. */
async function createIssues(ws: Ws, projectId: string, n: number, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}) {
  for (let done = 0; done < n; done += TX_MAX_CREATES) {
    const count = Math.min(TX_MAX_CREATES, n - done);
    await okSubmit(ws.stub, as(ws.owner), tx(projectId, Array.from({ length: count }, () => createOp(projectId, extra))));
  }
}

type CatchUp = {
  visibility: string[];
  /** Every message from hello to caught-up, in order. */
  messages: ServerMessage[];
  changes: Change[];
  pulls: number;
  caughtUpAt: number;
};

/** hello, then pull after every message that carries `upTo` and `more: true`, until `caught-up`. */
async function catchUp(sock: TestSocket, object: string, lastSyncId: number): Promise<CatchUp> {
  sock.send({ t: "hello", v: PROTOCOL_VERSION, object, lastSyncId });
  const messages: ServerMessage[] = [];
  let pulls = 0;
  for (;;) {
    const m = await sock.next();
    messages.push(m);
    if (m.t === "resnapshot") throw new Error("unexpected resnapshot");
    if (m.t === "caught-up") break;
    if (m.t === "changes" && m.more && m.upTo !== undefined) {
      pulls++;
      sock.send({ t: "pull", after: m.upTo });
    }
  }
  const vis = messages.find((m) => m.t === "visibility");
  const last = messages[messages.length - 1] as Extract<ServerMessage, { t: "caught-up" }>;
  return {
    visibility: vis?.t === "visibility" ? vis.projectIds : [],
    messages,
    changes: messages.flatMap((m) => (m.t === "changes" ? m.changes : [])),
    pulls,
    caughtUpAt: last.syncId,
  };
}

/** Opens a socket and catches it up to the current end of the log. */
async function connected(ws: Ws, cookie: string): Promise<TestSocket> {
  const sock = await openSocket(ws.workspaceId, cookie);
  await catchUp(sock, ws.object, await current(ws));
  return sock;
}

const isChanges = (m: ServerMessage): m is ChangesMessage => m.t === "changes";
/**
 * `n` short comments on a new issue of `projectId`, logged now; their ids. Large changes come from editing them
 * (`comment.update` logs one change, its body): issue text is held to `ISSUE_INDEXED_MAX_BYTES` (final review A-I2).
 */
async function commentsOn(ws: Ws, projectId: string, n: number): Promise<string[]> {
  const issueId = crypto.randomUUID();
  const ids = Array.from({ length: n }, () => crypto.randomUUID());
  await okSubmit(ws.stub, as(ws.owner), tx(projectId, [createOp(projectId, { issueId }), ...ids.map((commentId): Op => ({ kind: "comment.create", commentId, issueId, body: "c" }))]));
  return ids;
}
const editComments = (ids: string[], body: string): Op[] => ids.map((commentId) => ({ kind: "comment.update", commentId, body }));

const entityIds = (m: ServerMessage) => (m.t === "changes" ? m.changes.map((c) => c.entityId) : []);

describe("hub", () => {
  it("edit from A reaches B", async () => {
    const ws = await setup();
    const b = uid("b");
    const a = await connected(ws, ws.ownerCookie);
    const bs = await connected(ws, await addMember(ws, b));

    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    a.send({ t: "tx", tx: t });

    const toB = await bs.next(isChanges);
    expect(entityIds(toB)).toEqual(issueIds(t));
    expect(toB).toMatchObject({ more: false });
    expect(toB).not.toHaveProperty("upTo");

    const first = await a.next();
    expect(first.t).toBe("changes");
    expect(entityIds(first)).toEqual(issueIds(t));
    const ack = await a.next();
    expect(ack).toMatchObject({ t: "ack", txId: t.id, syncId: (first as ChangesMessage).changes[0]!.syncId });
    expect(ack.t === "ack" && ack.created?.[0]?.key).toBe("WEB-1");
  });

  it("a rejected tx is answered to the sender only", async () => {
    const ws = await setup();
    const viewer = uid("viewer");
    const a = await connected(ws, ws.ownerCookie);
    const vs = await connected(ws, await addMember(ws, viewer, "viewer"));

    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    vs.send({ t: "tx", tx: t });
    expect(await vs.next()).toMatchObject({ t: "reject", txId: t.id, code: "forbidden" });

    // Nothing reached A: its next message is the change of a later tx.
    const later = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), later);
    expect(entityIds(await a.next())).toEqual(issueIds(later));
  });

  it("an unexpected apply error is answered with reject internal", async () => {
    const ws = await setup();
    const a = await connected(ws, ws.ownerCookie);
    // A project with no counters row makes issue.create throw a plain Error, not a Reject.
    await runInDurableObject(ws.stub, (_instance, state) => {
      state.storage.sql.exec("DELETE FROM counters WHERE project_id = ?", ws.projectId);
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = tx(ws.projectId, [createOp(ws.projectId)]);
      a.send({ t: "tx", tx: t });
      expect(await a.next()).toEqual({ t: "reject", txId: t.id, code: "internal", message: "internal error" });
      // The submit RPC shares the path.
      const rpc = tx(ws.projectId, [createOp(ws.projectId)]);
      expect(await submit(ws.stub, as(ws.owner), rpc)).toEqual({ ok: false, code: "internal", message: "internal error" });
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    // Nothing was written, and the socket stays open for the next transaction.
    expect(await current(ws)).toBe(9);
    a.sendRaw(KEEPALIVE_PING);
    expect(await a.nextRaw()).toBe(KEEPALIVE_PONG);
  });

  it("a submit RPC reaches open sockets", async () => {
    const ws = await setup();
    const a = await connected(ws, ws.ownerCookie);
    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    const m = await a.next();
    expect(m).toMatchObject({ t: "changes", more: false });
    expect(entityIds(m)).toEqual(issueIds(t));
  });

  it("private project changes do not reach non-members", async () => {
    const ws = await setup();
    const b = uid("b");
    const bs = await connected(ws, await addMember(ws, b));
    const secret = await addPrivateProject(ws, "SEC");

    const hidden = tx(secret, [createOp(secret)]);
    await okSubmit(ws.stub, as(ws.owner), hidden);
    const visible = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), visible);

    // B's next message is the visible change: the hidden one was never sent.
    expect(entityIds(await bs.next())).toEqual(issueIds(visible));
  });

  it("hello catches up from lastSyncId", async () => {
    const ws = await setup();
    const txs = [0, 1, 2].map(() => tx(ws.projectId, [createOp(ws.projectId)]));
    const results = [];
    for (const t of txs) results.push(await okSubmit(ws.stub, as(ws.owner), t));

    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    const r = await catchUp(sock, ws.object, results[0]!.syncId);
    expect(r.changes.map((c) => c.entityId)).toEqual([...issueIds(txs[1]!), ...issueIds(txs[2]!)]);
    expect(r.caughtUpAt).toBe(results[2]!.syncId);
    expect(r.messages.map((m) => m.t)).toEqual(["visibility", "changes", "caught-up"]);
  });

  it("catch-up is batched", async () => {
    const ws = await setup();
    const from = await current(ws);
    await createIssues(ws, ws.projectId, CATCHUP_BATCH + 1);

    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: from });
    expect((await sock.next()).t).toBe("visibility");
    const first = await sock.next();
    expect(first).toMatchObject({ t: "changes", more: true, upTo: from + CATCHUP_BATCH });
    expect((first as ChangesMessage).changes).toHaveLength(CATCHUP_BATCH);

    sock.send({ t: "pull", after: from + CATCHUP_BATCH });
    const rest = await sock.next();
    expect(rest).toMatchObject({ t: "changes", more: false, upTo: from + CATCHUP_BATCH + 1 });
    expect((rest as ChangesMessage).changes.map((c) => c.syncId)).toEqual([from + CATCHUP_BATCH + 1]);
    expect(await sock.next()).toEqual({ t: "caught-up", syncId: from + CATCHUP_BATCH + 1 });
  });

  it("catch-up advances past an invisible range", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const secret = await addPrivateProject(ws, "SEC");
    const from = await current(ws);
    await createIssues(ws, secret, CATCHUP_BATCH);
    const visible = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), visible);
    const end = await current(ws);

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: from });
    expect((await sock.next()).t).toBe("visibility");
    expect(await sock.next()).toEqual({ t: "changes", changes: [], more: true, upTo: from + CATCHUP_BATCH });

    sock.send({ t: "pull", after: from + CATCHUP_BATCH });
    const last = await sock.next();
    expect(last).toMatchObject({ t: "changes", more: false, upTo: end });
    expect(entityIds(last)).toEqual(issueIds(visible));
    expect(await sock.next()).toEqual({ t: "caught-up", syncId: end });
  });

  it("a socket in catch-up receives no fan-out until caught-up", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    await createIssues(ws, ws.projectId, 2 * CATCHUP_BATCH + 50);
    const a = await connected(ws, ws.ownerCookie);

    const bs = await openSocket(ws.workspaceId, cookie);
    bs.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: 0 });
    expect((await bs.next()).t).toBe("visibility");
    const firstBatch = await bs.next();
    expect(firstBatch).toMatchObject({ t: "changes", more: true, upTo: CATCHUP_BATCH });

    // A commits while B is mid catch-up.
    const mid = tx(ws.projectId, [createOp(ws.projectId)]);
    a.send({ t: "tx", tx: mid });
    await a.next((m) => m.t === "ack");

    // B pulls slowly; every message until caught-up is a catch-up message.
    const messages: ServerMessage[] = [firstBatch];
    let after = CATCHUP_BATCH;
    for (;;) {
      bs.send({ t: "pull", after });
      const m = await bs.next();
      messages.push(m);
      if (m.t === "changes") {
        // A fan-out carries no upTo and more: false; a catch-up batch always ends with upTo.
        expect(m.upTo).toBeDefined();
        for (const c of m.changes) {
          expect(c.syncId).toBeGreaterThan(after);
          expect(c.syncId).toBeLessThanOrEqual(m.upTo!);
        }
        if (!m.more) break;
        after = m.upTo!;
      }
    }
    const caughtUp = await bs.next();
    expect(caughtUp.t).toBe("caught-up");

    // Every change exactly once, in order, A's included: the cursor never skipped a range.
    const ids = messages.flatMap((m) => (m.t === "changes" ? m.changes.map((c) => c.syncId) : []));
    const end = await current(ws);
    expect(ids).toEqual(Array.from({ length: end }, (_, i) => i + 1));
    expect(messages.flatMap(entityIds)).toContain(issueIds(mid)[0]);

    // Caught up: A's next tx reaches B by fan-out.
    const after2 = tx(ws.projectId, [createOp(ws.projectId)]);
    a.send({ t: "tx", tx: after2 });
    const fanOut = await bs.next();
    expect(fanOut).toMatchObject({ t: "changes", more: false });
    expect(fanOut).not.toHaveProperty("upTo");
    expect(entityIds(fanOut)).toEqual(issueIds(after2));
  });

  it("refreshVisibility keeps caughtUp", async () => {
    const ws = await setup();
    const b = uid("b");
    const c = uid("c");
    const secret = await addPrivateProject(ws, "SEC");
    const a = await connected(ws, ws.ownerCookie);
    const bs = await connected(ws, await addMember(ws, b));
    const cs = await connected(ws, await addMember(ws, c));

    await mirror(
      ws,
      (sql) => {
        sql.exec("DELETE FROM members WHERE user_id = ?", c);
        sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", secret, b);
      },
      [
        { table: "members", userId: c },
        { table: "project_members", userId: b, projectId: secret },
      ],
    );
    expect((await cs.closed).code).toBe(4403);
    const vis = await bs.next();
    expect(vis).toEqual({ t: "visibility", projectIds: [ws.projectId, secret].sort() });

    const t = tx(secret, [createOp(secret)]);
    a.send({ t: "tx", tx: t });
    // The visibility change is followed by the unread count (Task 2.4), which this test does not need.
    const fanOut = await bs.next((m) => m.t !== "notifications");
    expect(fanOut).toMatchObject({ t: "changes", more: false });
    expect(entityIds(fanOut)).toEqual(issueIds(t));
  });

  it("hello sends the visible project set", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const mine = await addPrivateProject(ws, "MINE", [b]);
    await addPrivateProject(ws, "OTHER");

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: 0 });
    expect(await sock.next()).toEqual({ t: "visibility", projectIds: [ws.projectId, mine].sort() });
    expect((await sock.next()).t).toBe("changes");
  });

  it("adding B to a private project sends visibility to B's open socket", async () => {
    const ws = await setup();
    const b = uid("b");
    const other = uid("other");
    const secret = await addPrivateProject(ws, "SEC");
    const bs = await connected(ws, await addMember(ws, b));
    const os = await connected(ws, await addMember(ws, other));

    await mirror(ws, (sql) => sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", secret, b), [
      { table: "project_members", userId: b, projectId: secret },
      // A projects row refreshes every socket; `other`'s set does not change.
      { table: "projects", projectId: secret },
    ]);
    expect(await bs.next()).toEqual({ t: "visibility", projectIds: [ws.projectId, secret].sort() });

    // `other` got no visibility: its next message is the change of a later tx.
    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    expect(entityIds(await os.next())).toEqual(issueIds(t));
  });

  it("removing B from a private project sends visibility without it and stops fan-out for it", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const secret = await addPrivateProject(ws, "SEC", [b]);
    const bs = await connected(ws, cookie);

    // Before: B gets the project's changes.
    const before = tx(secret, [createOp(secret)]);
    await okSubmit(ws.stub, as(ws.owner), before);
    expect(entityIds(await bs.next())).toEqual(issueIds(before));

    await mirror(
      ws,
      (sql) => sql.exec("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", secret, b),
      [{ table: "project_members", userId: b, projectId: secret }],
    );
    expect(await bs.next()).toEqual({ t: "visibility", projectIds: [ws.projectId] });

    const hidden = tx(secret, [createOp(secret)]);
    await okSubmit(ws.stub, as(ws.owner), hidden);
    const sentinel = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), sentinel);
    expect(entityIds(await bs.next((m) => m.t !== "notifications"))).toEqual(issueIds(sentinel));
  });

  it("resnapshot when lastSyncId is below the pruned floor", async () => {
    const ws = await setup();
    await createIssues(ws, ws.projectId, 10);
    await runInDurableObject(ws.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '10' WHERE key = 'pruned_floor'");
    });
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: 5 });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
  });

  it("hello ahead of current gets resnapshot", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: (await current(ws)) + 1 });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
  });

  it("hello too far behind gets resnapshot", async () => {
    const ws = await setup();
    // CATCHUP_MAX is 5,500 changes; a test-only gap in sync_id stands in for them.
    await runInDurableObject(ws.stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO sync_log (sync_id, tx_id, actor, entity, entity_id, project_id, action, data, created_at) VALUES (10000, 'gap', '{}', 'member', 'x', NULL, 'update', '{}', 0)",
      );
    });
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: 1 });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
  });

  it("pull below the pruned floor gets resnapshot", async () => {
    const ws = await setup();
    await createIssues(ws, ws.projectId, 10);
    const sock = await connected(ws, ws.ownerCookie);
    await runInDurableObject(ws.stub, (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '10' WHERE key = 'pruned_floor'");
    });
    sock.send({ t: "pull", after: 5 });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
  });

  it("pull before hello is ignored", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "pull", after: 0 });
    // Messages are answered in order: had the pull been answered, its reply would come first.
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: await current(ws) });
    expect((await sock.next()).t).toBe("visibility");
  });

  it("a pull after a hello that got resnapshot is ignored", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    const end = await current(ws);

    // A first hello answered with resnapshot.
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(crypto.randomUUID()), lastSyncId: end });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
    sock.send({ t: "pull", after: end });
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: end });
    expect((await sock.next()).t).toBe("visibility");
    expect((await sock.next((m) => m.t === "caught-up")).t).toBe("caught-up");

    // A hello after an accepted one, answered with resnapshot, also stops pulls.
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: end + 1 });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
    sock.send({ t: "pull", after: end });
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: end });
    expect((await sock.next()).t).toBe("visibility");
  });

  it("a pull from a caught-up socket stops its fan-out until caught up again", async () => {
    const ws = await setup();
    await createIssues(ws, ws.projectId, CATCHUP_BATCH + 50);
    const sock = await connected(ws, ws.ownerCookie);

    sock.send({ t: "pull", after: 0 });
    const first = await sock.next();
    expect(first).toMatchObject({ t: "changes", more: true, upTo: CATCHUP_BATCH });

    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    sock.send({ t: "pull", after: CATCHUP_BATCH });
    // No fan-out came between the batches: the next message is the pull's answer.
    const rest = await sock.next();
    expect(rest).toMatchObject({ t: "changes", more: false, upTo: await current(ws) });
    expect(entityIds(rest)).toContain(issueIds(t)[0]);
    expect((await sock.next()).t).toBe("caught-up");
  });

  it("expired session closes the socket", async () => {
    const ws = await setup();
    const sock = await connected(ws, ws.ownerCookie);
    await runInDurableObject(ws.stub, (_instance, state) => {
      for (const s of state.getWebSockets()) {
        s.serializeAttachment({ ...s.deserializeAttachment(), sessionExpiresAt: Date.now() - 1 });
      }
    });
    sock.send({ t: "pull", after: 0 });
    expect((await sock.closed).code).toBe(4401);
  });

  it("the expiry alarm closes sockets whose session expired", async () => {
    const ws = await setup();
    const sock = await connected(ws, ws.ownerCookie);
    const b = uid("b");
    const keep = await connected(ws, await addMember(ws, b));
    await runInDurableObject(ws.stub, (_instance, state) => {
      for (const s of state.getWebSockets(ws.owner)) {
        s.serializeAttachment({ ...s.deserializeAttachment(), sessionExpiresAt: Date.now() - 1 });
      }
    });
    expect(await runDurableObjectAlarm(ws.stub)).toBe(true);
    expect((await sock.closed).code).toBe(4401);

    // The other socket stays open and the alarm is set again for its expiry.
    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    expect(entityIds(await keep.next())).toEqual(issueIds(t));
    const alarm = await runInDurableObject(ws.stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBeGreaterThan(Date.now());
  });

  it("removing a member stops fan-out to their open socket", async () => {
    const ws = await setup();
    const b = uid("b");
    const bs = await connected(ws, await addMember(ws, b));
    const seen = bs.frames.length;

    await mirror(ws, (sql) => sql.exec("DELETE FROM members WHERE user_id = ?", b), [{ table: "members", userId: b }]);
    expect((await bs.closed).code).toBe(4403);

    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    expect(bs.frames.slice(seen)).toEqual([]);
  });

  it("a removed member cannot reconnect", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const bs = await connected(ws, cookie);
    await mirror(ws, (sql) => sql.exec("DELETE FROM members WHERE user_id = ?", b), [{ table: "members", userId: b }]);
    await bs.closed;

    // B's D1 membership row is still there; the object refuses.
    const res = await syncUpgrade(ws.workspaceId, cookie);
    expect(res.status).toBe(403);
    expect(res.webSocket).toBeNull();
  });

  it("non-member cannot connect", async () => {
    const ws = await setup();
    const stranger = uid("stranger");
    const { cookie } = await signIn(stranger);
    const forged = { "x-filigree-actor": JSON.stringify({ userId: ws.owner, sessionExpiresAt: Date.now() + 60_000 }) };

    for (const headers of [{}, forged]) {
      const res = await syncUpgrade(ws.workspaceId, cookie, { headers });
      expect(res.status).toBe(403);
      expect(res.webSocket).toBeNull();
    }

    // In the D1 directory but not in the object: the Worker's actor header names the real user.
    const ghost = uid("ghost");
    await ensureUser(ghost);
    await env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)")
      .bind(ws.workspaceId, ghost)
      .run();
    const ghostCookie = (await signIn(ghost)).cookie;
    const res = await syncUpgrade(ws.workspaceId, ghostCookie, { headers: forged });
    expect(res.status).toBe(403);
    expect(res.webSocket).toBeNull();
  });

  it("an upgrade without a session gets 401", async () => {
    const ws = await setup();
    const res = await syncUpgrade(ws.workspaceId, "");
    expect(res.status).toBe(401);
  });

  it("sync upgrade with foreign Origin → 403", async () => {
    const ws = await setup();
    const forged = { "x-filigree-actor": JSON.stringify({ userId: ws.owner, sessionExpiresAt: Date.now() + 60_000 }) };
    // The Origin check runs before the session check: no cookie still gets 403, not 401.
    for (const origin of ["https://evil.example", null]) {
      const res = await syncUpgrade(ws.workspaceId, "", { origin });
      expect(res.status).toBe(403);
      expect(res.webSocket).toBeNull();
    }
    for (const opts of [
      { origin: "https://evil.example" },
      { origin: null },
      { origin: "https://evil.example", headers: forged },
      { origin: null, headers: forged },
    ]) {
      const res = await syncUpgrade(ws.workspaceId, ws.ownerCookie, opts);
      expect(res.status).toBe(403);
      expect(res.webSocket).toBeNull();
    }
  });

  it("hello for another object gets resnapshot", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(crypto.randomUUID()), lastSyncId: await current(ws) });
    expect(await sock.next()).toEqual({ t: "resnapshot" });
  });

  it("catch-up scans by sync_id range", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const hidden: string[] = [];
    for (let i = 0; i < 7; i++) hidden.push(await addPrivateProject(ws, `P${i}`));
    const projects = [ws.projectId, ...hidden];
    const from = await current(ws);
    for (let round = 0; round < 2; round++) {
      for (const p of projects) await createIssues(ws, p, 25);
    }

    const sock = await openSocket(ws.workspaceId, cookie);
    const r = await catchUp(sock, ws.object, from);
    const batches = r.messages.filter(isChanges);
    expect(batches.some((m) => m.more && m.upTo !== undefined && m.changes.length < CATCHUP_BATCH)).toBe(true);
    expect(r.pulls).toBeGreaterThan(0);

    const expected = await runInDurableObject(ws.stub, (_instance, state) =>
      state.storage.sql
        .exec<{ sync_id: number }>(
          "SELECT sync_id FROM sync_log WHERE sync_id > ? AND (project_id IS NULL OR project_id = ?) ORDER BY sync_id",
          from,
          ws.projectId,
        )
        .toArray()
        .map((row) => row.sync_id),
    );
    expect(expected).toHaveLength(50);
    expect(r.changes.map((c) => c.syncId)).toEqual(expected);
  });

  it("changes messages stay under the byte cap", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const a = await connected(ws, ws.ownerCookie);
    const bs = await connected(ws, cookie);

    // Fan-out: 4 changes of ~60 KB each, over the cap together.
    const comments = await commentsOn(ws, ws.projectId, 4);
    await bs.next((m) => entityIds(m).includes(comments[3]!)); // their creation, out of the way
    const wide = tx(ws.projectId, editComments(comments, "x".repeat(60_000)));
    a.send({ t: "tx", tx: wide });
    const parts: string[] = [];
    const want = new Set(comments);
    while (want.size > 0) {
      const raw = await bs.nextRaw();
      parts.push(raw);
      for (const id of entityIds(JSON.parse(raw) as ServerMessage)) want.delete(id);
    }
    expect(parts.length).toBeGreaterThan(1);
    for (const [i, raw] of parts.entries()) {
      expect(bytes(raw)).toBeLessThanOrEqual(CHANGES_MAX_BYTES);
      const m = JSON.parse(raw) as ChangesMessage;
      expect(m.more).toBe(i < parts.length - 1);
      expect(m).not.toHaveProperty("upTo");
    }

    // Catch-up: 4 changes of 150 KB each (75,000 two-byte characters) need a pull.
    const edited = await commentsOn(ws, ws.projectId, 4);
    const from = await current(ws);
    for (const id of edited) await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, editComments([id], "é".repeat(75_000))));
    const fresh = await openSocket(ws.workspaceId, cookie);
    const startFrame = fresh.frames.length;
    const r = await catchUp(fresh, ws.object, from);
    expect(r.changes).toHaveLength(4);
    expect(r.pulls).toBeGreaterThanOrEqual(1);
    // A batch (the messages up to one carrying upTo) stops after the change that reaches the cap.
    const perBatch: number[] = [];
    let inBatch = 0;
    for (const m of r.messages.filter(isChanges)) {
      inBatch += m.changes.length;
      if (m.upTo !== undefined) {
        perBatch.push(inBatch);
        inBatch = 0;
      }
    }
    expect(perBatch).toEqual([2, 2]);
    for (const raw of fresh.frames.slice(startFrame)) expect(bytes(raw)).toBeLessThanOrEqual(CHANGES_MAX_BYTES);
  });

  it("the byte stop counts rows the socket cannot see", async () => {
    const ws = await setup();
    const b = uid("b");
    const cookie = await addMember(ws, b);
    const secret = await addPrivateProject(ws, "SEC");
    const hidden = await commentsOn(ws, secret, 3);
    const from = await current(ws);
    for (const id of hidden) await okSubmit(ws.stub, as(ws.owner), tx(secret, editComments([id], "é".repeat(75_000))));

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.object, lastSyncId: from });
    expect((await sock.next()).t).toBe("visibility");
    // Two hidden 150 KB rows reach the cap: the batch stops after the second.
    expect(await sock.next()).toEqual({ t: "changes", changes: [], more: true, upTo: from + 2 });
  });

  it("a hello with a missing or other protocol version closes the socket with 4426", async () => {
    const ws = await setup();
    const hellos = [
      { t: "hello", object: ws.object, lastSyncId: 0 },
      { t: "hello", v: PROTOCOL_VERSION - 1, object: ws.object, lastSyncId: 0 },
      { t: "hello", v: PROTOCOL_VERSION + 1, object: ws.object, lastSyncId: 0 },
      // A later protocol may change the hello's other fields too: the version is judged first.
      { t: "hello", v: PROTOCOL_VERSION + 1, object: 7 },
    ];
    for (const hello of hellos) {
      const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
      sock.sendRaw(JSON.stringify(hello));
      expect((await sock.closed).code).toBe(4426);
      expect(sock.frames).toEqual([]);
    }
  });

  it("a malformed or oversized frame closes the socket with 1007", async () => {
    const ws = await setup();
    const notJson = await openSocket(ws.workspaceId, ws.ownerCookie);
    notJson.sendRaw("not json");
    expect((await notJson.closed).code).toBe(1007);

    const badShape = await openSocket(ws.workspaceId, ws.ownerCookie);
    badShape.sendRaw(JSON.stringify({ t: "nope" }));
    expect((await badShape.closed).code).toBe(1007);

    const oversized = await openSocket(ws.workspaceId, ws.ownerCookie);
    // Valid field by field (each description within ISSUE_TEXT_MAX_BYTES), but over TX_MAX_BYTES as a whole.
    const big = tx(
      ws.projectId,
      Array.from({ length: 17 }, () => createOp(ws.projectId, { description: "x".repeat(49_000) })),
    );
    expect(transaction.safeParse(big).success).toBe(true);
    const frame = JSON.stringify({ t: "tx", tx: big });
    expect(bytes(frame)).toBeGreaterThan(TX_MAX_BYTES);
    oversized.sendRaw(frame);
    expect((await oversized.closed).code).toBe(1007);

    // A tx frame with no usable id cannot be answered, so it closes too.
    for (const raw of [{ t: "tx", tx: { projectId: ws.projectId, ops: [] } }, { t: "tx", tx: { id: 7 } }, { t: "tx" }]) {
      const noId = await openSocket(ws.workspaceId, ws.ownerCookie);
      noId.sendRaw(JSON.stringify(raw));
      expect((await noId.closed).code, JSON.stringify(raw)).toBe(1007);
    }
  });

  it("a tx frame that fails the schema gets reject invalid", async () => {
    const ws = await setup();
    const sock = await connected(ws, ws.ownerCookie);
    // An op kind from another protocol version (version skew), and a known op with a bad field.
    const newer = { id: crypto.randomUUID(), projectId: ws.projectId, ops: [{ kind: "issue.teleport", issueId: "i1" }] };
    sock.sendRaw(JSON.stringify({ t: "tx", tx: newer }));
    expect(await sock.next()).toMatchObject({ t: "reject", txId: newer.id, code: "invalid" });
    const badField = { id: "not-a-uuid", projectId: ws.projectId, ops: [createOp(ws.projectId)] };
    sock.sendRaw(JSON.stringify({ t: "tx", tx: badField }));
    expect(await sock.next()).toMatchObject({ t: "reject", txId: "not-a-uuid", code: "invalid" });
    // The socket stays open and keeps working.
    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    sock.send({ t: "tx", tx: t });
    expect(await sock.next((m) => m.t === "ack")).toMatchObject({ t: "ack", txId: t.id });
    sock.close();
  });

  it("a reject message carries the zod path", async () => {
    const ws = await setup();
    const sock = await connected(ws, ws.ownerCookie);
    const bad = { id: crypto.randomUUID(), projectId: ws.projectId, ops: [{ kind: "issue.update", issueId: "i1", patch: { priority: 9 } }] };
    sock.sendRaw(JSON.stringify({ t: "tx", tx: bad }));
    const reject = await sock.next();
    expect(reject).toMatchObject({ t: "reject", txId: bad.id, code: "invalid" });
    expect(reject.t === "reject" && reject.message).toMatch(/^tx\.ops\.0\.patch\.priority: /);
    // The submit RPC names the path too (from the transaction down).
    const r = await submit(ws.stub, as(ws.owner), bad as unknown as Transaction);
    expect(r).toMatchObject({ ok: false, code: "invalid" });
    expect(!r.ok && r.message).toMatch(/^ops\.0\.patch\.priority: /);
    sock.close();
  });

  it("keep-alive pings are answered", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.sendRaw(KEEPALIVE_PING);
    expect(await sock.nextRaw()).toBe(KEEPALIVE_PONG);
  });

  it("fan-out survives hibernation", async () => {
    const ws = await setup();
    const b = uid("b");
    const bs = await connected(ws, await addMember(ws, b));
    await evictDurableObject(ws.stub);

    const t = tx(ws.projectId, [createOp(ws.projectId)]);
    await okSubmit(ws.stub, as(ws.owner), t);
    expect(entityIds(await bs.next())).toEqual(issueIds(t));
  });

  it("catch-up is split-equivalent", async () => {
    const ws = await setup();
    const [both, onlyA, onlyB] = [uid("both"), uid("onlya"), uid("onlyb")];
    const cookies = { both: await addMember(ws, both), onlyA: await addMember(ws, onlyA), onlyB: await addMember(ws, onlyB) };
    const pa = await addPrivateProject(ws, "PA", [both, onlyA]);
    const pb = await addPrivateProject(ws, "PB", [both, onlyB]);
    for (let round = 0; round < 3; round++) {
      await createIssues(ws, pa, 50);
      await createIssues(ws, pb, 50);
      await createIssues(ws, ws.projectId, 10);
    }

    const run = async (cookie: string) => {
      const sock = await openSocket(ws.workspaceId, cookie);
      const r = await catchUp(sock, ws.object, 0);
      return { visibility: r.visibility, changes: new Map(r.changes.map((c) => [c.syncId, JSON.stringify(c)])) };
    };
    const ab = await run(cookies.both);
    const a = await run(cookies.onlyA);
    const b = await run(cookies.onlyB);
    expect(ab.visibility).toEqual([ws.projectId, pa, pb].sort());
    expect(a.visibility).toEqual([ws.projectId, pa].sort());
    expect(b.visibility).toEqual([ws.projectId, pb].sort());

    const merged = new Map([...a.changes, ...b.changes]);
    expect([...merged].sort(([x], [y]) => x - y)).toEqual([...ab.changes].sort(([x], [y]) => x - y));
    expect(a.changes.size).toBeLessThan(ab.changes.size);
    expect(b.changes.size).toBeLessThan(ab.changes.size);
  });
});
