// Task 2.4: in-app notifications, written by the object after the commit (no Queue), pushed to the
// recipient's sockets, marked read with `notification.markRead`, and listed through the HTTP route.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Role, WorkflowStateCategory } from "@filigree/domain";
import {
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_RETENTION_DAYS,
  NOTIFICATION_ROW_BUDGET,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  notificationPage,
  workspaceObjectName,
  type Actor,
  type Notification,
  type Op,
  type ServerMessage,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it, vi } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { writeNotifications, type NotifyEvent } from "../src/workspace/notify";
import { addIssues, addMember, addProject, createWorkspace, okSubmit, openSocket, ORIGIN, signIn, submit, type Stub, type TestSocket } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = {
  workspaceId: string;
  projectId: string;
  owner: string;
  ownerCookie: string;
  stub: Stub;
  states: Record<WorkflowStateCategory, string>;
};

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const stub = workspaceStub(env, workspaceId);
  const states = await runInDurableObject(
    stub,
    (_i, state) =>
      Object.fromEntries(
        state.storage.sql
          .exec<{ id: string; category: string }>("SELECT id, category FROM workflow_states WHERE project_id = ?", projectId)
          .toArray()
          .map((r) => [r.category, r.id]),
      ) as Record<WorkflowStateCategory, string>,
  );
  return { workspaceId, projectId, owner, ownerCookie: (await signIn(owner)).cookie, stub, states };
}

/** A member with a session. */
async function member(ws: Ws, role: Role = "member"): Promise<{ id: string; cookie: string }> {
  const id = uid(role);
  return { id, cookie: await addMember(ws.workspaceId, id, role) };
}

const sql = <T extends Record<string, SqlStorageValue>>(ws: Ws, query: string, ...bindings: unknown[]) =>
  runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<T>(query, ...bindings).toArray());

type Row = { user_id: string; project_id: string; issue_id: string; kind: string; actor: string; created_at: number; read_at: number | null; id: string };
const rowsOf = (ws: Ws, userId: string) =>
  sql<Row>(ws, "SELECT * FROM notifications WHERE user_id = ? ORDER BY created_at, id", userId);
const allRows = (ws: Ws) => sql<Row>(ws, "SELECT * FROM notifications ORDER BY user_id, created_at, id");

const syncEnd = async (ws: Ws) => (await sql<{ s: number }>(ws, "SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log"))[0]!.s;

/** Opens a socket, says hello at the log's end and waits for `caught-up`. */
async function connect(ws: Ws, cookie: string): Promise<TestSocket> {
  const sock = await openSocket(ws.workspaceId, cookie);
  sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: await syncEnd(ws) });
  await sock.next((m) => m.t === "caught-up");
  return sock;
}

const isNotifications = (m: ServerMessage): m is Extract<ServerMessage, { t: "notifications" }> => m.t === "notifications";

async function newIssue(ws: Ws, actor: string, extra: Partial<Extract<Op, { kind: "issue.create" }>> = {}, projectId = ws.projectId): Promise<string> {
  const issueId = crypto.randomUUID();
  await okSubmit(ws.stub, as(actor), tx(projectId, { kind: "issue.create", issueId, projectId, title: "An issue", ...extra }));
  return issueId;
}

const assign = (issueId: string, assigneeId: string | null): Op => ({ kind: "issue.update", issueId, patch: { assigneeId } });
const comment = (issueId: string, body = "A comment"): Op => ({ kind: "comment.create", commentId: crypto.randomUUID(), issueId, body });
const markRead = (r: { created_at: number; id: string }): Op => ({ kind: "notification.markRead", createdAt: r.created_at, id: r.id });

/** `GET /api/w/:id/notifications` as the web app sends it: the session cookie and the protocol header. */
const listPage = (ws: Ws, cookie: string | null, cursor?: string, protocol: string | null = String(PROTOCOL_VERSION)) => {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  if (protocol !== null) headers[PROTOCOL_HEADER] = protocol;
  const query = cursor === undefined ? "" : `?cursor=${encodeURIComponent(cursor)}`;
  return exports.default.fetch(new Request(`${ORIGIN}/api/w/${ws.workspaceId}/notifications${query}`, { headers }));
};

describe("who is notified", () => {
  it("assigning B notifies B, not the actor", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner);
    const before = Date.now();
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, assign(issueId, b.id)));

    const rows = await rowsOf(ws, b.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ project_id: ws.projectId, issue_id: issueId, kind: "assigned", read_at: null });
    expect(JSON.parse(rows[0]!.actor)).toEqual({ userId: ws.owner, via: null });
    expect(rows[0]!.created_at).toBeGreaterThanOrEqual(before);
    expect(rows[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(await rowsOf(ws, ws.owner)).toEqual([]);

    // Assigning yourself, or unassigning, notifies nobody.
    await okSubmit(ws.stub, as(b.id), tx(ws.projectId, assign(issueId, b.id)));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, assign(issueId, null)));
    const self = await newIssue(ws, b.id);
    await okSubmit(ws.stub, as(b.id), tx(ws.projectId, assign(self, b.id)));
    expect(await allRows(ws)).toHaveLength(1);
  });

  it("an issue created with an assignee notifies the assignee", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner, { assigneeId: b.id });
    expect(await rowsOf(ws, b.id)).toEqual([expect.objectContaining({ issue_id: issueId, kind: "assigned" })]);
    // Created by the assignee, or unassigned: nobody.
    await newIssue(ws, b.id, { assigneeId: b.id });
    await newIssue(ws, ws.owner);
    expect(await allRows(ws)).toHaveLength(1);
  });

  it("a bulk assign of 3 issues gives the assignee 3 rows", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issues = [await newIssue(ws, ws.owner), await newIssue(ws, ws.owner), await newIssue(ws, ws.owner)];
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...issues.map((i) => assign(i, b.id))));
    const rows = await rowsOf(ws, b.id);
    expect(rows.map((r) => r.issue_id).sort()).toEqual([...issues].sort());
    expect(rows.every((r) => r.kind === "assigned")).toBe(true);
    // One transaction, one `now`.
    expect(new Set(rows.map((r) => r.created_at)).size).toBe(1);
  });

  it("a state change notifies the assignee and the creator; a comment adds earlier commenters", async () => {
    const ws = await setup();
    const [b, c, d] = [await member(ws), await member(ws), await member(ws)];
    // Created by C, assigned to B.
    const issueId = await newIssue(ws, c.id, { assigneeId: b.id });
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { stateId: ws.states.started } }));
    const kinds = async () =>
      Object.fromEntries(
        await Promise.all([b, c, d, { id: ws.owner }].map(async (u) => [u.id, (await rowsOf(ws, u.id)).map((r) => r.kind)] as const)),
      );
    expect(await kinds()).toEqual({ [b.id]: ["assigned", "state_changed"], [c.id]: ["state_changed"], [d.id]: [], [ws.owner]: [] });

    // D comments: B and C hear of it. Then the owner comments: B, C and D (an earlier commenter).
    await okSubmit(ws.stub, as(d.id), tx(ws.projectId, comment(issueId)));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, comment(issueId)));
    expect(await kinds()).toEqual({
      [b.id]: ["assigned", "state_changed", "commented", "commented"],
      [c.id]: ["state_changed", "commented", "commented"],
      [d.id]: ["commented"],
      [ws.owner]: [],
    });

    // A state "change" to the same state changes nothing and notifies nobody.
    const count = (await allRows(ws)).length;
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { stateId: ws.states.started } }));
    expect(await allRows(ws)).toHaveLength(count);
  });

  it("a mention in a comment notifies the mentioned member", async () => {
    const ws = await setup();
    const [b, c] = [await member(ws), await member(ws)];
    const issueId = await newIssue(ws, ws.owner, { assigneeId: b.id });
    await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(ws.projectId, comment(issueId, `@[C](${c.id}) and @[B](${b.id}), see this. @[Ghost](u-not-a-member) @[Me](${ws.owner})`)),
    );
    // C is mentioned; B is the assignee and mentioned, and the row takes "mentioned" (one row per issue).
    expect((await rowsOf(ws, c.id)).map((r) => r.kind)).toEqual(["mentioned"]);
    expect((await rowsOf(ws, b.id)).map((r) => r.kind)).toEqual(["assigned", "mentioned"]);
    expect(await rowsOf(ws, "u-not-a-member")).toEqual([]);
    expect(await rowsOf(ws, ws.owner)).toEqual([]);
  });

  it("several kinds in one transaction give one row per issue, the first of mentioned, assigned, commented, state_changed", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner);
    await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(ws.projectId, { kind: "issue.update", issueId, patch: { stateId: ws.states.started, assigneeId: b.id } }, comment(issueId)),
    );
    expect((await rowsOf(ws, b.id)).map((r) => r.kind)).toEqual(["assigned"]);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId, patch: { stateId: ws.states.completed } }, comment(issueId)));
    expect((await rowsOf(ws, b.id)).map((r) => r.kind)).toEqual(["assigned", "commented"]);
  });

  it("a user who cannot see the project is not notified", async () => {
    const ws = await setup();
    const [b, c] = [await member(ws), await member(ws)];
    const secret = await addProject(ws.workspaceId, "SEC", "private", [c.id]);
    // B is a workspace member but not in the private project: assigning or mentioning B writes nothing.
    const issueId = await newIssue(ws, ws.owner, { assigneeId: b.id }, secret);
    await okSubmit(ws.stub, as(ws.owner), tx(secret, comment(issueId, `@[B](${b.id})`), assign(issueId, b.id)));
    expect(await rowsOf(ws, b.id)).toEqual([]);
    // C is in it and is notified; once out of it (and a viewer can see a workspace project), C hears nothing more.
    await okSubmit(ws.stub, as(ws.owner), tx(secret, comment(issueId, `@[C](${c.id})`)));
    expect((await rowsOf(ws, c.id)).map((r) => r.kind)).toEqual(["mentioned"]);
    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [] }));
    await okSubmit(ws.stub, as(ws.owner), tx(secret, comment(issueId, `@[C](${c.id})`)));
    expect(await rowsOf(ws, c.id)).toHaveLength(1);
  });

  it("a replayed transaction does not notify again", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner);
    const t = tx(ws.projectId, assign(issueId, b.id));
    const first = await okSubmit(ws.stub, as(ws.owner), t);
    const again = await okSubmit(ws.stub, as(ws.owner), t);
    expect(again).toMatchObject({ replay: true, syncId: first.syncId });
    expect(await rowsOf(ws, b.id)).toHaveLength(1);
  });
});

describe("the push", () => {
  it("a notifying edit writes its rows after the commit and pushes them to the recipient's sockets", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner);
    const a = await connect(ws, ws.ownerCookie);
    const [b1, b2] = [await connect(ws, b.cookie), await connect(ws, b.cookie)];

    const t = tx(ws.projectId, assign(issueId, b.id));
    a.send({ t: "tx", tx: t });
    const ack = await a.next((m) => m.t === "ack" || m.t === "reject");
    expect(ack).toMatchObject({ t: "ack", txId: t.id });

    const [row] = await rowsOf(ws, b.id);
    const expected: Notification = {
      id: row!.id,
      createdAt: row!.created_at,
      projectId: ws.projectId,
      issueId,
      kind: "assigned",
      actor: { userId: ws.owner, via: null },
      readAt: null,
    };
    // Every socket of B gets the new row itself, so the client needs no request.
    for (const sock of [b1, b2]) {
      const push = await sock.next(isNotifications);
      expect(push).toEqual({ t: "notifications", unread: 1, items: [expected] });
    }
    // The actor gets no push.
    a.send({ t: "pull", after: await syncEnd(ws) });
    await a.next((m) => m.t === "caught-up");
    expect(a.frames.map((f) => JSON.parse(f) as ServerMessage).filter(isNotifications)).toEqual([]);
  });

  it("a failed notification write is logged and never blocks the ack or the edit", async () => {
    const ws = await setup();
    const b = await member(ws);
    const issueId = await newIssue(ws, ws.owner);
    const a = await connect(ws, ws.ownerCookie);
    await sql(ws, "DROP TABLE notifications");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = tx(ws.projectId, assign(issueId, b.id));
      a.send({ t: "tx", tx: t });
      expect(await a.next((m) => m.t === "ack" || m.t === "reject")).toMatchObject({ t: "ack", txId: t.id });
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
    expect(await sql(ws, "SELECT assignee_id FROM issues WHERE id = ?", issueId)).toEqual([{ assignee_id: b.id }]);
  });
});

describe("notification.markRead", () => {
  async function notified(ws: Ws, b: { id: string }): Promise<Row> {
    const issueId = await newIssue(ws, ws.owner);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, assign(issueId, b.id)));
    const rows = await rowsOf(ws, b.id);
    return rows[rows.length - 1]!;
  }

  it("markRead updates the count in the caller's other tab", async () => {
    const ws = await setup();
    const b = await member(ws);
    const first = await notified(ws, b);
    await notified(ws, b);
    const [tab1, tab2] = [await connect(ws, b.cookie), await connect(ws, b.cookie)];

    const t = tx(null, markRead(first));
    tab1.send({ t: "tx", tx: t });
    expect(await tab1.next((m) => m.t === "ack" || m.t === "reject")).toMatchObject({ t: "ack", txId: t.id });
    const read = { t: "notifications", unread: 1, read: [{ createdAt: first.created_at, id: first.id }] };
    expect(await tab2.next(isNotifications)).toEqual(read);
    // The tab that sent it gets the same push, before its ack.
    const tab1Messages = tab1.frames.map((f) => JSON.parse(f) as ServerMessage);
    expect(tab1Messages.filter(isNotifications)).toEqual([read]);
    expect(tab1Messages.findIndex(isNotifications)).toBeLessThan(tab1Messages.findIndex((m) => m.t === "ack"));
    expect((await rowsOf(ws, b.id)).map((r) => r.read_at !== null)).toEqual([true, false]);
  });

  it("markRead only affects the caller's notifications", async () => {
    const ws = await setup();
    const [b, c] = [await member(ws), await member(ws)];
    const row = await notified(ws, b);
    const cSock = await connect(ws, c.cookie);
    const t = tx(null, markRead(row));
    cSock.send({ t: "tx", tx: t });
    expect(await cSock.next((m) => m.t === "ack" || m.t === "reject")).toMatchObject({ t: "reject", txId: t.id, code: "not_found" });
    expect(await submit(ws.stub, as(c.id), tx(null, markRead(row)))).toMatchObject({ ok: false, code: "not_found" });
    expect((await rowsOf(ws, b.id))[0]!.read_at).toBeNull();
    // A viewer may mark their own read.
    const v = await member(ws, "viewer");
    const vRow = await notified(ws, v);
    await okSubmit(ws.stub, as(v.id), tx(null, markRead(vRow)));
    expect((await rowsOf(ws, v.id))[0]!.read_at).not.toBeNull();
  });

  it("markRead writes no sync_log change and is acked", async () => {
    const ws = await setup();
    const b = await member(ws);
    const row = await notified(ws, b);
    const end = await syncEnd(ws);
    const sock = await connect(ws, b.cookie);
    const t = tx(null, markRead(row));
    sock.send({ t: "tx", tx: t });
    // Task 2.1's no-op rule: acked at the log's current end.
    expect(await sock.next((m) => m.t === "ack" || m.t === "reject")).toMatchObject({ t: "ack", txId: t.id, syncId: end });
    expect(await syncEnd(ws)).toBe(end);
    expect(await sql(ws, "SELECT tx_id, project_id FROM applied_tx WHERE tx_id = ?", t.id)).toEqual([{ tx_id: t.id, project_id: null }]);
    // Already read: a no-op, still acked, still nothing logged.
    const r = await okSubmit(ws.stub, as(b.id), tx(null, markRead(row)));
    expect(r).toMatchObject({ syncId: end, changes: [], rowsWritten: 1 });
    expect(await syncEnd(ws)).toBe(end);
  });
});

describe("the list", () => {
  it("rows older than the retention window are neither counted nor listed", async () => {
    const ws = await setup();
    const b = await member(ws);
    const [oldIssue, newIssue2, fresh] = await addIssues(ws.workspaceId, ws.projectId, 3);
    const day = 86_400_000;
    const outside = Date.now() - (NOTIFICATION_RETENTION_DAYS + 1) * day;
    const inside = Date.now() - (NOTIFICATION_RETENTION_DAYS - 1) * day;
    // Written straight into the table: one unread row just outside the window, one just inside.
    for (const [issueId, at] of [
      [oldIssue!, outside],
      [newIssue2!, inside],
    ] as const) {
      await sql(
        ws,
        "INSERT INTO notifications (id, user_id, project_id, issue_id, kind, actor, created_at, read_at) VALUES (?, ?, ?, ?, 'assigned', ?, ?, NULL)",
        crypto.randomUUID(),
        b.id,
        ws.projectId,
        issueId,
        JSON.stringify(as(ws.owner)),
        at,
      );
    }
    const page = notificationPage.parse(await (await listPage(ws, b.cookie)).json());
    expect(page.items.map((n) => n.issueId)).toEqual([newIssue2]);
    expect(page).toMatchObject({ unread: 1, nextCursor: null });

    // The push after a new notification counts the window only.
    const sock = await connect(ws, b.cookie);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, assign(fresh!, b.id)));
    expect(await sock.next(isNotifications)).toMatchObject({ t: "notifications", unread: 2 });
  });

  it("losing a project pushes the unread count without its rows", async () => {
    const ws = await setup();
    const b = await member(ws);
    const secret = await addProject(ws.workspaceId, "SEC", "private", [b.id]);
    const [inSecret] = await addIssues(ws.workspaceId, secret, 1);
    const open = await newIssue(ws, ws.owner);
    await okSubmit(ws.stub, as(ws.owner), tx(secret, assign(inSecret!, b.id)));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, assign(open, b.id)));
    const sock = await connect(ws, b.cookie);

    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [] }));
    expect(await sock.next((m) => m.t === "visibility")).toMatchObject({ projectIds: [ws.projectId] });
    expect(await sock.next(isNotifications)).toEqual({ t: "notifications", unread: 1 });

    // An owner's visible set is every project: a new project pushes them no count.
    const ownerSock = await connect(ws, ws.ownerCookie);
    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.create", projectId: crypto.randomUUID(), key: "NEW", name: "New", visibility: "workspace" }));
    await ownerSock.next((m) => m.t === "visibility");
    ownerSock.send({ t: "pull", after: await syncEnd(ws) });
    await ownerSock.next((m) => m.t === "caught-up");
    expect(ownerSock.frames.map((f) => JSON.parse(f) as ServerMessage).filter(isNotifications)).toEqual([]);
  });

  it("the notifications list pages 50 and hides projects the user cannot see", async () => {
    const ws = await setup();
    const b = await member(ws);
    const secret = await addProject(ws.workspaceId, "SEC", "private", [b.id]);
    const open = await addIssues(ws.workspaceId, ws.projectId, 60);
    const hidden = await addIssues(ws.workspaceId, secret, 5);
    // 60 in WEB over two transactions, then 5 in SEC (newest).
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...open.slice(0, 30).map((i) => assign(i, b.id))));
    await new Promise((r) => setTimeout(r, 2));
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...open.slice(30).map((i) => assign(i, b.id))));
    await new Promise((r) => setTimeout(r, 2));
    await okSubmit(ws.stub, as(ws.owner), tx(secret, ...hidden.map((i) => assign(i, b.id))));
    expect(await rowsOf(ws, b.id)).toHaveLength(65);

    const read = async (cursor?: string) => {
      const res = await listPage(ws, b.cookie, cursor);
      expect(res.status).toBe(200);
      return notificationPage.parse(await res.json());
    };
    // While B can see SEC, the 5 SEC rows come first.
    const seeing = await read();
    expect(seeing.unread).toBe(65);
    expect(seeing.items.slice(0, 5).every((n) => n.projectId === secret)).toBe(true);

    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [] }));
    const first = await read();
    expect(first.items).toHaveLength(NOTIFICATION_PAGE_SIZE);
    expect(first.unread).toBe(60);
    expect(first.nextCursor).not.toBeNull();
    const second = await read(first.nextCursor!);
    expect(second.items).toHaveLength(10);
    expect(second.nextCursor).toBeNull();
    const all = [...first.items, ...second.items];
    expect(all.every((n) => n.projectId === ws.projectId)).toBe(true);
    expect(new Set(all.map((n) => n.issueId))).toEqual(new Set(open));
    // Newest first.
    const keys = all.map((n) => [n.createdAt, n.id] as const);
    const sorted = [...keys].sort((x, y) => y[0] - x[0] || (y[1] < x[1] ? -1 : y[1] > x[1] ? 1 : 0));
    expect(keys).toEqual(sorted);
    expect(first.items[0]).toEqual({
      id: expect.any(String),
      createdAt: expect.any(Number),
      projectId: ws.projectId,
      issueId: expect.any(String),
      kind: "assigned",
      actor: { userId: ws.owner, via: null },
      readAt: null,
    });
    // Only one's own.
    const own = await read();
    const ownerPage = notificationPage.parse(await (await listPage(ws, ws.ownerCookie)).json());
    expect(ownerPage).toEqual({ items: [], nextCursor: null, unread: 0 });
    expect(own.items).toHaveLength(NOTIFICATION_PAGE_SIZE);
  });

  it("refuses a non-member, a bad cursor and an old protocol", async () => {
    const ws = await setup();
    const outsider = (await signIn(uid("outsider"))).cookie;
    expect((await listPage(ws, outsider)).status).toBe(403);
    expect((await listPage(ws, null)).status).toBe(401);
    for (const cursor of ["nope", "1:x", `-1:${crypto.randomUUID()}`, ""]) {
      expect((await listPage(ws, ws.ownerCookie, cursor)).status, cursor).toBe(400);
    }
    // A bundle from before this protocol is told to reload, as with a snapshot page.
    expect((await listPage(ws, ws.ownerCookie, undefined, null)).status).toBe(426);
    expect((await listPage(ws, ws.ownerCookie, undefined, String(PROTOCOL_VERSION - 1))).status).toBe(426);
    expect((await listPage(ws, ws.ownerCookie)).status).toBe(200);
  });
});

describe("rows written", () => {
  it("rows written stay in budget", async () => {
    const ws = await setup();
    const [b, c] = [await member(ws), await member(ws)];
    const issueId = await newIssue(ws, c.id, { assigneeId: b.id });
    const measured: Record<string, number> = {};

    // The notification write itself: 1 row per recipient.
    const write = (events: NotifyEvent[], actor = ws.owner) =>
      runInDurableObject(ws.stub, (_i, state) => writeNotifications(state.storage, as(actor), events, Date.now()));
    const one = await write([{ kind: "assigned", issueId, projectId: ws.projectId, assigneeId: b.id }]);
    measured["assigned, 1 recipient"] = one.rowsWritten;
    expect(one.rowsWritten).toBe(1 * NOTIFICATION_ROW_BUDGET);
    const two = await write([{ kind: "state_changed", issueId, projectId: ws.projectId }]);
    measured["state_changed, assignee + creator"] = two.rowsWritten;
    expect(two.rowsWritten).toBe(2 * NOTIFICATION_ROW_BUDGET);
    const none = await write([{ kind: "state_changed", issueId, projectId: ws.projectId }], b.id);
    expect(none.rowsWritten).toBe(1 * NOTIFICATION_ROW_BUDGET); // the creator; never the actor

    // notification.markRead: the row and applied_tx.
    const row = (await rowsOf(ws, b.id))[0]!;
    const r = await okSubmit(ws.stub, as(b.id), tx(null, markRead(row)));
    measured["notification.markRead"] = r.rowsWritten;
    expect(r.rowsWritten).toBeLessThanOrEqual(ROWS_WRITTEN_BUDGET["notification.markRead"]);
    expect(r.rowsWritten).toBe(2);
    expect(measured).toEqual({ "assigned, 1 recipient": 1, "state_changed, assignee + creator": 2, "notification.markRead": 2 });
  });
});
