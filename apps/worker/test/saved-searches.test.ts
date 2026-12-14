// Task 3.7: saved searches. Workspace scope, so their changes carry `projectId: null`, which fan-out, catch-up and the
// snapshot send to every member; a private search must still reach its owner only (`Audience` in apply.ts).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { QUERY_MAX_LENGTH } from "@filigree/domain";
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  snapshotPage,
  type Actor,
  type Change,
  type Op,
  type SnapshotPage,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, addMember, createWorkspace, okSubmit, openSocket, signIn, submit, type Stub, type TestSocket } from "./helpers";

const as = (userId: string): Actor => ({ userId, via: null });
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const tx = (...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId: null, ops });

type Ws = { stub: Stub; workspaceId: string; owner: string; ownerCookie: string; other: string; otherCookie: string };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId } = await createWorkspace(owner);
  const other = uid("member");
  const otherCookie = await addMember(workspaceId, other);
  return { stub: workspaceStub(env, workspaceId), workspaceId, owner, ownerCookie: (await signIn(owner)).cookie, other, otherCookie };
}

const create = (savedSearchId: string, shared: boolean, query = "assignee: me state: Todo"): Op => ({
  kind: "savedSearch.create",
  savedSearchId,
  name: "My bugs",
  query,
  shared,
});
const update = (savedSearchId: string, patch: Extract<Op, { kind: "savedSearch.update" }>["patch"]): Op => ({ kind: "savedSearch.update", savedSearchId, patch });

/** Every page of the snapshot for `cookie`'s user, through the Worker. */
async function snapshotRows(workspaceId: string, cookie: string, entity: string): Promise<Record<string, unknown>[]> {
  const pages: SnapshotPage[] = [];
  let cursor: string | undefined;
  for (;;) {
    const url = new URL(`${ORIGIN}/api/w/${workspaceId}/snapshot`);
    if (cursor !== undefined) url.searchParams.set("cursor", cursor);
    const res = await exports.default.fetch(new Request(url, { headers: { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) } }));
    expect(res.status).toBe(200);
    const page = snapshotPage.parse(await res.json()) as SnapshotPage;
    pages.push(page);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return pages.flatMap((p) => p.entities.filter((g) => g.entity === entity).flatMap((g) => g.rows));
}

/** A socket caught up to the log's end, from there (its frames hold only what comes after). */
async function liveSocket(ws: Ws, cookie: string): Promise<TestSocket> {
  const socket = await openSocket(ws.workspaceId, cookie);
  socket.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.workspaceId, lastSyncId: await logEnd(ws) });
  await socket.next((m) => m.t === "caught-up");
  return socket;
}

/** The saved-search changes a catch-up from `lastSyncId` sends `cookie`'s user. */
async function caughtUpChanges(ws: Ws, cookie: string, lastSyncId: number): Promise<Change[]> {
  const socket = await openSocket(ws.workspaceId, cookie);
  socket.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.workspaceId, lastSyncId });
  const changes: Change[] = [];
  for (;;) {
    const m = await socket.next((x) => x.t === "changes" || x.t === "caught-up");
    if (m.t === "caught-up") break;
    if (m.t === "changes") changes.push(...m.changes.filter((c) => c.entity === "saved_search"));
  }
  socket.close();
  return changes;
}

/** The saved-search changes in every frame `socket` received. */
const savedSearchChanges = (socket: TestSocket): Change[] =>
  socket.frames
    .map((f) => JSON.parse(f) as { t: string; changes?: Change[] })
    .filter((m) => m.t === "changes")
    .flatMap((m) => m.changes!.filter((c) => c.entity === "saved_search"));

const logEnd = (ws: Ws) =>
  runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ n: number }>("SELECT COALESCE(MAX(sync_id), 0) AS n FROM sync_log").one().n);

/** A transaction acked and fanned out: the owner's own socket has its changes once this returns. */
async function committed(ws: Ws, ownerSocket: TestSocket, t: Transaction): Promise<void> {
  await okSubmit(ws.stub, as(ws.owner), t);
  await ownerSocket.next((m) => m.t === "changes" && m.changes.some((c) => c.txId === t.id));
}

describe("saved searches", () => {
  it("a private saved search never reaches another member's socket or snapshot", async () => {
    const ws = await setup();
    const mine = await liveSocket(ws, ws.ownerCookie);
    const theirs = await liveSocket(ws, ws.otherCookie);
    const id = crypto.randomUUID();
    const before = await logEnd(ws);

    const created = tx(create(id, false));
    await committed(ws, mine, created);
    await committed(ws, mine, tx(update(id, { name: "Renamed", query: "label: bug" })));
    // A later shared change reaches both: once it has, the private ones would have too.
    const marker = crypto.randomUUID();
    await committed(ws, mine, tx(create(marker, true)));
    await theirs.next((m) => m.t === "changes" && m.changes.some((c) => c.entityId === marker));

    expect(savedSearchChanges(mine).map((c) => [c.entityId, c.action])).toEqual([
      [id, "insert"],
      [id, "update"],
      [marker, "insert"],
    ]);
    expect(savedSearchChanges(theirs).map((c) => c.entityId)).toEqual([marker]);
    // No frame the other member got names the private search at all.
    expect(theirs.frames.some((f) => f.includes(id))).toBe(false);
    // The audience is the object's own: never in a change a client gets.
    expect(mine.frames.some((f) => f.includes("audience"))).toBe(false);
    mine.close();
    theirs.close();

    // Catch-up, from before the create.
    expect((await caughtUpChanges(ws, ws.otherCookie, before)).map((c) => c.entityId)).toEqual([marker]);
    expect((await caughtUpChanges(ws, ws.ownerCookie, before)).map((c) => c.entityId)).toEqual([id, id, marker]);

    // The snapshot.
    expect((await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).map((r) => r.id)).toEqual([marker]);
    const own = await snapshotRows(ws.workspaceId, ws.ownerCookie, "saved_search");
    expect(own.find((r) => r.id === id)).toEqual({ id, ownerId: ws.owner, name: "Renamed", query: "label: bug", shared: false, createdAt: expect.any(Number) });
    expect(own).toHaveLength(2);
  });

  it("unsharing a saved search deletes it from the other members", async () => {
    const ws = await setup();
    const id = crypto.randomUUID();
    await okSubmit(ws.stub, as(ws.owner), tx(create(id, true)));
    expect((await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).map((r) => r.id)).toEqual([id]);
    const before = await logEnd(ws);

    const mine = await liveSocket(ws, ws.ownerCookie);
    const theirs = await liveSocket(ws, ws.otherCookie);
    const unshare = tx(update(id, { shared: false }));
    const r = await okSubmit(ws.stub, as(ws.owner), unshare);
    expect(r.rowsWritten).toBe(ROWS_WRITTEN_BUDGET["savedSearch.update"]);
    await theirs.next((m) => m.t === "changes" && m.changes.some((c) => c.txId === unshare.id));
    await mine.next((m) => m.t === "changes" && m.changes.some((c) => c.txId === unshare.id));
    // Live: the other member gets a delete, the owner keeps the row with `shared` off.
    expect(savedSearchChanges(theirs).map((c) => [c.action, c.data])).toEqual([["delete", {}]]);
    expect(savedSearchChanges(mine).map((c) => [c.action, c.data])).toEqual([["update", { shared: false }]]);
    mine.close();
    theirs.close();

    // On catch-up.
    expect((await caughtUpChanges(ws, ws.otherCookie, before)).map((c) => c.action)).toEqual(["delete"]);
    expect((await caughtUpChanges(ws, ws.ownerCookie, before)).map((c) => c.action)).toEqual(["update"]);
    // And the snapshot.
    expect(await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).toEqual([]);
    expect(await snapshotRows(ws.workspaceId, ws.ownerCookie, "saved_search")).toEqual([expect.objectContaining({ id, shared: false })]);
  });

  it("sharing a saved search inserts it for the other members, live and on catch-up", async () => {
    const ws = await setup();
    const id = crypto.randomUUID();
    const before = await logEnd(ws);
    await okSubmit(ws.stub, as(ws.owner), tx(create(id, false, 'state: "In Progress"')));

    const theirs = await liveSocket(ws, ws.otherCookie);
    const share = tx(update(id, { shared: true, name: "Team bugs" }));
    const r = await okSubmit(ws.stub, as(ws.owner), share);
    expect(r.rowsWritten).toBe(3);
    const row = { id, ownerId: ws.owner, name: "Team bugs", query: 'state: "In Progress"', shared: true, createdAt: expect.any(Number) };
    const pushed = await theirs.next((m) => m.t === "changes" && m.changes.some((c) => c.txId === share.id));
    // The whole row as an insert: the other member held nothing to update.
    expect(pushed).toMatchObject({ changes: [{ entity: "saved_search", entityId: id, projectId: null, action: "insert", data: row }] });
    theirs.close();

    // On catch-up from before the create: the private create is left out, the share's insert is sent.
    expect((await caughtUpChanges(ws, ws.otherCookie, before)).map((c) => [c.action, c.data])).toEqual([["insert", row]]);
    expect((await caughtUpChanges(ws, ws.ownerCookie, before)).map((c) => c.action)).toEqual(["insert", "insert"]);
    expect(await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).toEqual([row]);
  });

  it("only its owner changes or deletes a saved search, and a delete is hard", async () => {
    const ws = await setup();
    const priv = crypto.randomUUID();
    const pub = crypto.randomUUID();
    await okSubmit(ws.stub, as(ws.owner), tx(create(priv, false), create(pub, true)));
    // Someone else's private search does not exist for them; a shared one is not theirs to change.
    expect(await submit(ws.stub, as(ws.other), tx(update(priv, { name: "Mine now" })))).toMatchObject({ ok: false, code: "not_found" });
    expect(await submit(ws.stub, as(ws.other), tx({ kind: "savedSearch.delete", savedSearchId: priv }))).toMatchObject({ ok: false, code: "not_found" });
    expect(await submit(ws.stub, as(ws.other), tx(update(pub, { name: "Mine now" })))).toMatchObject({ ok: false, code: "forbidden" });
    expect(await submit(ws.stub, as(ws.other), tx({ kind: "savedSearch.delete", savedSearchId: pub }))).toMatchObject({ ok: false, code: "forbidden" });
    expect(await submit(ws.stub, as(ws.owner), tx(create(pub, false)))).toMatchObject({ ok: false, code: "conflict" });

    const deleted = await okSubmit(ws.stub, as(ws.owner), tx({ kind: "savedSearch.delete", savedSearchId: pub }));
    expect(deleted.changes).toEqual([expect.objectContaining({ entity: "saved_search", entityId: pub, projectId: null, action: "delete", data: {} })]);
    const left = await runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<{ id: string }>("SELECT id FROM saved_searches").toArray().map((r) => r.id));
    expect(left).toEqual([priv]);
  });

  it("an owner or admin may unshare or delete someone else's shared view, never rename it or touch a private one (M2)", async () => {
    const ws = await setup();
    const admin = uid("admin");
    await addMember(ws.workspaceId, admin, "admin");
    const pub = crypto.randomUUID();
    const priv = crypto.randomUUID();
    // The member's views: one shared, one private.
    await okSubmit(ws.stub, as(ws.other), tx(create(pub, true), create(priv, false)));
    expect(await submit(ws.stub, as(admin), tx(update(pub, { name: "Mine now" })))).toMatchObject({ ok: false, code: "forbidden" });
    expect(await submit(ws.stub, as(admin), tx(update(pub, { shared: false, name: "x" })))).toMatchObject({ ok: false, code: "forbidden" });
    expect(await submit(ws.stub, as(admin), tx({ kind: "savedSearch.delete", savedSearchId: priv }))).toMatchObject({ ok: false, code: "not_found" });

    // Unshared by the admin: the owner keeps it (an update to them), everyone else gets a delete.
    const unshared = await okSubmit(ws.stub, as(admin), tx(update(pub, { shared: false })));
    expect(unshared.rowsWritten).toBe(ROWS_WRITTEN_BUDGET["savedSearch.update"]);
    expect(unshared.changes.map((c) => [c.action, c.audience])).toEqual([
      ["update", { only: ws.other }],
      ["delete", { except: ws.other }],
    ]);
    expect((await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).map((r) => r.id).sort()).toEqual([priv, pub].sort());
    expect(await snapshotRows(ws.workspaceId, ws.ownerCookie, "saved_search")).toEqual([]);

    // Shared again by its owner, then deleted by the workspace owner: gone for everyone.
    await okSubmit(ws.stub, as(ws.other), tx(update(pub, { shared: true })));
    const deleted = await okSubmit(ws.stub, as(ws.owner), tx({ kind: "savedSearch.delete", savedSearchId: pub }));
    expect(deleted.rowsWritten).toBe(ROWS_WRITTEN_BUDGET["savedSearch.delete"]);
    expect(deleted.changes).toEqual([expect.objectContaining({ action: "delete" })]);
    expect(deleted.changes[0]!.audience).toBeUndefined();
    expect((await snapshotRows(ws.workspaceId, ws.otherCookie, "saved_search")).map((r) => r.id)).toEqual([priv]);
  });

  it("a viewer saves searches too; the query is capped at QUERY_MAX_LENGTH and kept as typed", async () => {
    const ws = await setup();
    const viewer = uid("viewer");
    await addMember(ws.workspaceId, viewer, "viewer");
    const id = crypto.randomUUID();
    // Kept as typed, even when it does not parse (the bar shows its error).
    const raw = `  State:Open ,, (unclosed ${"x".repeat(QUERY_MAX_LENGTH - 30)}`;
    expect(raw.length).toBeLessThanOrEqual(QUERY_MAX_LENGTH);
    await okSubmit(ws.stub, as(viewer), tx(create(id, false, raw)));
    const stored = await runInDurableObject(ws.stub, (_i, state) =>
      state.storage.sql.exec<{ query: string; owner_id: string; shared: number }>("SELECT query, owner_id, shared FROM saved_searches WHERE id = ?", id).one(),
    );
    expect(stored).toEqual({ query: raw, owner_id: viewer, shared: 0 });
    const tooLong = await submit(ws.stub, as(viewer), tx(create(crypto.randomUUID(), false, "x".repeat(QUERY_MAX_LENGTH + 1))));
    expect(tooLong).toMatchObject({ ok: false, code: "invalid" });
  });

  it("rows written stay in budget", async () => {
    const ws = await setup();
    const id = crypto.randomUUID();
    const rows = async (op: Op) => (await okSubmit(ws.stub, as(ws.owner), tx(op))).rowsWritten;
    // The row 1 (`WITHOUT ROWID`, no index), `sync_log` 1, `applied_tx` 1.
    expect(await rows(create(id, false))).toBe(ROWS_WRITTEN_BUDGET["savedSearch.create"]);
    expect(await rows(update(id, { query: "label: bug" }))).toBe(3);
    expect(await rows(update(id, { shared: true }))).toBe(3);
    // Unsharing logs an update and a delete.
    expect(await rows(update(id, { shared: false }))).toBe(ROWS_WRITTEN_BUDGET["savedSearch.update"]);
    expect(await rows({ kind: "savedSearch.delete", savedSearchId: id })).toBe(ROWS_WRITTEN_BUDGET["savedSearch.delete"]);
    expect([ROWS_WRITTEN_BUDGET["savedSearch.create"], ROWS_WRITTEN_BUDGET["savedSearch.update"], ROWS_WRITTEN_BUDGET["savedSearch.delete"]]).toEqual([3, 4, 3]);
  });
});
