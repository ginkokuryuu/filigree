import "fake-indexeddb/auto";
import type { Issue, Member, Project, WorkflowState } from "@filigree/domain";
import {
  KEEPALIVE_MS,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  LIVENESS_TIMEOUT_MS,
  CLOSE_UPDATE_REQUIRED,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  EXPECTED_USER_HEADER,
  ISSUE_INDEXED_MAX_BYTES,
  TX_MAX_INDEXED_BYTES_SEVERAL,
  type Change,
  type ClientMessage,
  type EntityName,
  type Notification,
  type NotificationPage,
  type ServerMessage,
  type SnapshotPage,
  type Transaction,
} from "@filigree/sync";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { databaseName, openPersistence, type Persistence } from "../store/persist";
import { WorkspaceStore } from "../store/workspace-store";
import { SyncClient, uuidv7, type SyncClientOptions, type WebSocketLike } from "./sync-client";

const W = "w1";
const ME = "u1";

const member: Member = { userId: ME, role: "member", name: "Ada", image: null, joinedAt: 1 };
const project = (id: string, key: string): Project => ({
  id,
  key,
  name: key,
  visibility: "workspace",
  createdAt: 1,
  archivedAt: null,
  color: null,
});
const state = (id: string, projectId: string): WorkflowState => ({
  id,
  projectId,
  name: "Todo",
  category: "unstarted",
  position: 0,
});
const issue = (id: string, projectId: string, over: Partial<Issue> = {}): Issue => ({
  id,
  projectId,
  number: 1,
  title: "Old title",
  description: "",
  stateId: `s-${projectId}`,
  assigneeId: null,
  creatorId: ME,
  createdAt: 1,
  updatedAt: 1,
  priority: 0,
  sortOrder: null,
  deletedAt: null,
  deletedBy: null,
  archivedAt: null,
  ...over,
});

type Rows = { entity: EntityName; rows: object[] }[];
const page = (entities: Rows, over: Partial<SnapshotPage> = {}): SnapshotPage => ({
  object: null,
  syncId: null,
  nextCursor: null,
  ...over,
  entities: entities.map((g) => ({ entity: g.entity, rows: g.rows.map((r) => ({ ...r })) })),
});
/** The rows of one project, as a snapshot or backfill returns them. */
const projectRows = (id: string, key: string, issues: Issue[] = [issue(`i-${id}`, id)]): Rows => [
  { entity: "project", rows: [project(id, key)] },
  { entity: "workflow_state", rows: [state(`s-${id}`, id)] },
  { entity: "issue", rows: issues },
];
/** One full snapshot page for projects p1 (WEB) and p2 (API), at syncId 10. */
const fullSnapshot = (syncId = 10): SnapshotPage =>
  page([{ entity: "member", rows: [member] }, ...projectRows("p1", "WEB"), ...projectRows("p2", "API")], {
    object: W,
    syncId,
  });

const change = (over: Partial<Change> & Pick<Change, "syncId" | "data">): Change => ({
  txId: `server-${over.syncId}`,
  actor: { userId: "u2", via: null },
  entity: "issue",
  entityId: "i-p1",
  projectId: "p1",
  action: "update",
  ...over,
});

// --- fake socket ---

class FakeSocket implements WebSocketLike {
  onopen: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  readonly sent: string[] = [];
  /** Bytes queued and not yet sent; a test sets it to play a slow upload. */
  bufferedAmount = 0;
  closedWith: number | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000): void {
    this.closedWith = code;
  }

  open(): void {
    this.onopen?.(new Event("open"));
  }
  receive(msg: ServerMessage | string): void {
    this.onmessage?.(new MessageEvent("message", { data: typeof msg === "string" ? msg : JSON.stringify(msg) }));
  }
  serverClose(code: number): void {
    this.onclose?.(new CloseEvent("close", { code }));
  }
  /** Parsed client messages, keep-alives left out. */
  messages(): ClientMessage[] {
    return this.sent.filter((s) => s !== KEEPALIVE_PING).map((s) => JSON.parse(s) as ClientMessage);
  }
  txIds(): string[] {
    return this.messages().flatMap((m) => (m.t === "tx" ? [m.tx.id] : []));
  }
}

// --- fake snapshot route ---

type Query = { cursor: string | null; projects: string[] | null };
/** A page, an HTTP status, or a promise of either (a held request). */
type Reply = SnapshotPage | number | Promise<SnapshotPage | number>;

class FakeServer {
  readonly requests: (Query & { path: string })[] = [];
  /** The protocol header of each request, in order. */
  readonly protocols: (string | null)[] = [];
  /** The expected-user header of each request, in order. */
  readonly users: (string | null)[] = [];
  constructor(private readonly handler: (q: Query) => Reply) {}

  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input), "http://localhost");
    const projects = url.searchParams.get("projects");
    const q: Query = { cursor: url.searchParams.get("cursor"), projects: projects === null ? null : projects.split(",") };
    this.requests.push({ ...q, path: url.pathname });
    this.protocols.push(new Headers(init?.headers).get(PROTOCOL_HEADER));
    this.users.push(new Headers(init?.headers).get(EXPECTED_USER_HEADER));
    const aborted = new Promise<never>((_, reject) =>
      init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
    );
    const reply = await Promise.race([Promise.resolve(this.handler(q)), aborted]);
    if (typeof reply === "number") return { ok: false, status: reply, json: async () => ({}) } as Response;
    return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(reply)) } as Response;
  }) as typeof fetch;
}

/** Serves `pages` in order by cursor: page i has nextCursor `c<i+1>`, the last has none. */
function pagedServer(pages: SnapshotPage[]): FakeServer {
  const chained = pages.map((p, i) => ({ ...p, nextCursor: i < pages.length - 1 ? `c${i + 1}` : null }));
  return new FakeServer((q) => chained[q.cursor === null ? 0 : Number(q.cursor.slice(1))] ?? 404);
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

// --- store and client ---

/** Wraps a real persistence so a test can wait for the outbox writes the store started. */
type Tracked = Persistence & { writes: Promise<void>[]; failPuts: { count: number } };
function track(inner: Persistence): Tracked {
  const writes: Promise<void>[] = [];
  const failPuts = { count: 0 };
  const record = (p: Promise<void>): Promise<void> => (writes.push(p), p);
  return {
    writes,
    failPuts,
    load: () => inner.load(),
    loadOutbox: () => inner.loadOutbox(),
    save: (delta) => record(inner.save(delta)),
    // The next `failPuts.count` outbox writes fail, as on a full disk.
    putOutbox: (tx) => {
      if (failPuts.count === 0) return record(inner.putOutbox(tx));
      failPuts.count--;
      return record(Promise.reject(new Error("QuotaExceededError")));
    },
    deleteOutbox: (ids) => record(inner.deleteOutbox(ids)),
    loadDisplay: (page) => inner.loadDisplay(page),
    loadDisplays: () => inner.loadDisplays(),
    saveDisplay: (page, value) => inner.saveDisplay(page, value),
    close: () => inner.close(),
    unsaved: inner.unsaved,
  };
}

let workspaceId = "";
let seq = 0;
const cleanup: (() => void)[] = [];

async function newStore(): Promise<{ store: WorkspaceStore; persistence: Tracked }> {
  const persistence = track(await openPersistence({ userId: ME, workspaceId }));
  cleanup.push(() => persistence.close());
  const store = new WorkspaceStore(persistence, { userId: ME });
  await store.load();
  return { store, persistence };
}

/** A store that already holds the full snapshot (cursor 10, p1 and p2 loaded). */
async function loadedStore(): Promise<{ store: WorkspaceStore; persistence: Tracked }> {
  const s = await newStore();
  s.store.loadSnapshotPage(fullSnapshot());
  return s;
}

function newClient(store: WorkspaceStore, server: FakeServer = new FakeServer(() => 500), extra: Partial<SyncClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const onReject = vi.fn();
  const onSignedOut = vi.fn();
  const onRemoved = vi.fn();
  const onUpdateRequired = vi.fn();
  const client = new SyncClient({
    workspaceId: W,
    object: W,
    store,
    socketFactory: (url) => {
      const s = new FakeSocket(url);
      sockets.push(s);
      return s;
    },
    fetch: server.fetch,
    onReject,
    onSignedOut,
    onRemoved,
    onUpdateRequired,
    ...extra,
  });
  cleanup.push(() => client.stop());
  const socket = (): FakeSocket => sockets[sockets.length - 1]!;
  return { client, server, sockets, socket, onReject, onSignedOut, onRemoved, onUpdateRequired };
}

/**
 * Opens the socket and plays the server's side of a hello up to `caught-up` at `syncId`, then waits
 * for the client's outbox read and resend.
 */
async function goLive(socket: FakeSocket, syncId: number, projectIds = ["p1", "p2"]): Promise<void> {
  socket.open();
  socket.receive({ t: "visibility", projectIds });
  socket.receive({ t: "changes", changes: [], more: false, upTo: syncId });
  socket.receive({ t: "caught-up", syncId });
  await flush();
}

/** Lets the 200 ms debounce fire, then waits for every write the store started. */
async function settle(persistence: Tracked): Promise<void> {
  await vi.advanceTimersByTimeAsync(200);
  await Promise.all(persistence.writes);
}

/** Lets pending promise chains (fake fetches, page handling) run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

async function outboxInDb(): Promise<Transaction[]> {
  const db = await openDB(databaseName(ME, workspaceId));
  const outbox = (await db.getAll("outbox")) as Transaction[];
  db.close();
  return outbox;
}

const updateOp = (issueId: string, title: string) => ({ kind: "issue.update" as const, issueId, patch: { title } });

beforeEach(() => {
  // fake-indexeddb schedules with setImmediate, so only the timers the client and store use are faked.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  workspaceId = `sync-${++seq}`;
});

afterEach(() => {
  for (const f of cleanup.splice(0).reverse()) f();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("sync client", () => {
  it("first start loads snapshot then says hello with its syncId", async () => {
    const { store } = await newStore();
    const { client, server, sockets, socket } = newClient(
      store,
      pagedServer([
        page([{ entity: "member", rows: [member] }, ...projectRows("p1", "WEB")], { object: W, syncId: 10 }),
        page(projectRows("p2", "API")),
      ]),
    );
    expect(client.loadProgress).toEqual({ pages: 0, done: false });
    // Before the first connection it is connecting, never offline (no "Offline" flash on open), and it has not
    // been live, so the footer reads "Connecting", not "Reconnecting".
    expect(client.status).toBe("connecting");
    expect(client.hasBeenLive).toBe(false);

    await client.start();

    expect(server.requests).toEqual([
      { path: `/api/w/${W}/snapshot`, cursor: null, projects: null },
      { path: `/api/w/${W}/snapshot`, cursor: "c1", projects: null },
    ]);
    expect(client.loadProgress).toEqual({ pages: 2, done: true });
    expect(store.lastSyncIds).toEqual({ [W]: 10 });
    expect(store.issues.get("i-p2")).toMatchObject({ key: "API-1" });
    expect(sockets).toHaveLength(1);
    expect(socket().url).toMatch(new RegExp(`^ws://[^/]+/api/w/${W}/sync$`));
    expect(client.status).toBe("connecting");

    socket().open();
    expect(socket().messages()).toEqual([{ t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 10 }]);
    expect(client.status).toBe("syncing");
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });
    socket().receive({ t: "changes", changes: [], more: false, upTo: 10 });
    socket().receive({ t: "caught-up", syncId: 10 });
    await flush();
    expect(client.status).toBe("live");
    // After a first load, the first visibility changes nothing.
    expect(server.requests).toHaveLength(2);
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2"] });
  });

  it("snapshot paging continues past an empty page", async () => {
    const { store } = await newStore();
    const { client, server } = newClient(
      store,
      pagedServer([
        page([{ entity: "member", rows: [member] }], { object: W, syncId: 7 }),
        page([]),
        page(projectRows("p1", "WEB")),
      ]),
    );

    await client.start();

    expect(server.requests.map((r) => r.cursor)).toEqual([null, "c1", "c2"]);
    expect(store.lastSyncIds).toEqual({ [W]: 7 });
    expect(store.issues.get("i-p1")).toMatchObject({ key: "WEB-1" });
    expect(client.loadProgress).toEqual({ pages: 3, done: true });
  });

  it("interrupted snapshot restarts on next start", async () => {
    const first = await newStore();
    const held = deferred<SnapshotPage>();
    const a = newClient(
      first.store,
      new FakeServer((q) =>
        q.cursor === null
          ? page([{ entity: "member", rows: [member] }, ...projectRows("p2", "API")], { object: W, syncId: 10, nextCursor: "c1" })
          : held.promise,
      ),
    );
    void a.client.start();
    await flush();
    expect(a.client.loadProgress).toEqual({ pages: 1, done: false });
    a.client.stop(); // the tab closes mid-snapshot
    await settle(first.persistence);

    const second = await newStore();
    expect(second.store.lastSyncIds).toEqual({});
    const b = newClient(
      second.store,
      pagedServer([page([{ entity: "member", rows: [member] }], { object: W, syncId: 14 }), page(projectRows("p1", "WEB"))]),
    );
    await b.client.start();

    expect(b.server.requests.map((r) => r.cursor)).toEqual([null, "c1"]);
    expect(second.store.lastSyncIds).toEqual({ [W]: 14 });
    expect(second.store.loadedProjects).toEqual({ [W]: ["p1"] });
    // The project the interrupted pages had, and the new snapshot does not, is gone.
    expect(second.store.projects.has("p2")).toBe(false);
    expect(second.store.issues.has("i-p2")).toBe(false);
    b.socket().open();
    expect(b.socket().messages()).toEqual([{ t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 14 }]);
  });

  it("unacked tx is resent after reconnect", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    const txId = client.mutate([updateOp("i-p1", "Mine")]);
    expect(socket().txIds()).toEqual([txId]);

    socket().serverClose(1006);
    expect(client.status).toBe("offline");
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);

    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });
    socket().receive({ t: "changes", changes: [], more: false, upTo: 10 });
    expect(socket().txIds()).toEqual([]); // not during catch-up
    socket().receive({ t: "caught-up", syncId: 10 });
    await flush();
    expect(socket().messages()).toEqual([
      { t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 10 },
      { t: "tx", tx: { id: txId, projectId: "p1", ops: [updateOp("i-p1", "Mine")] } },
    ]);
  });

  it("mutate during catch-up is sent after caught-up", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });

    const first = client.mutate([updateOp("i-p1", "One")]);
    const second = client.mutate([updateOp("i-p2", "Two")]);
    expect(store.issues.get("i-p1")).toMatchObject({ title: "One", pending: true });
    socket().receive({ t: "changes", changes: [], more: false, upTo: 10 });
    expect(socket().txIds()).toEqual([]);

    socket().receive({ t: "caught-up", syncId: 10 });

    await flush();
    expect(socket().txIds()).toEqual([first, second]);
  });

  it("permanent reject rolls back and emits onReject", async () => {
    const { store } = await loadedStore();
    const { client, socket, onReject } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    for (const code of ["forbidden", "invalid", "not_found", "conflict", "internal"] as const) {
      const txId = client.mutate([updateOp("i-p1", `Try ${code}`)]);
      expect(store.issues.get("i-p1")?.title).toBe(`Try ${code}`);
      socket().receive({ t: "reject", txId, code, message: `no: ${code}` });
      expect(store.issues.get("i-p1")).toMatchObject({ title: "Old title", pending: false });
      expect(onReject).toHaveBeenLastCalledWith(code, `no: ${code}`);
    }
    expect(store.pendingTransactions()).toEqual([]);
    expect(onReject).toHaveBeenCalledTimes(5);
  });

  it("a permanent reject calls the transaction's own onReject with the rolled-back transaction; an ack never does", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    const rejected = vi.fn();
    const ops = [updateOp("i-p1", "Refused")];
    const txId = client.mutate(ops, { onReject: rejected });
    const acked = vi.fn();
    const other = client.mutate([updateOp("i-p1", "Kept")], { onReject: acked });
    socket().receive({ t: "ack", txId: other, syncId: 11 });
    socket().receive({ t: "reject", txId, code: "forbidden", message: "no" });
    expect(rejected).toHaveBeenCalledTimes(1);
    expect(rejected).toHaveBeenCalledWith(expect.objectContaining({ id: txId, ops }));
    expect(acked).not.toHaveBeenCalled();
    // A second answer to the same transaction is ignored.
    socket().receive({ t: "reject", txId, code: "forbidden", message: "no" });
    expect(rejected).toHaveBeenCalledTimes(1);
  });

  it("rate_limited reject keeps the tx pending and resends it after backoff", async () => {
    const { store } = await loadedStore();
    const { client, socket, onReject } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    const txId = client.mutate([updateOp("i-p1", "Later")]);

    socket().receive({ t: "reject", txId, code: "rate_limited", message: "slow down" });
    expect(store.issues.get("i-p1")).toMatchObject({ title: "Later", pending: true });
    expect(store.pendingTransactions().map((t) => t.id)).toEqual([txId]);
    expect(onReject).not.toHaveBeenCalled();
    expect(socket().txIds()).toEqual([txId]);

    await vi.advanceTimersByTimeAsync(250);
    expect(socket().txIds()).toEqual([txId, txId]);

    // Again: the next wait is longer (at most 500 ms).
    socket().receive({ t: "reject", txId, code: "rate_limited", message: "slow down" });
    await vi.advanceTimersByTimeAsync(500);
    expect(socket().txIds()).toEqual([txId, txId, txId]);

    socket().receive({ t: "ack", txId, syncId: 11 });
    expect(store.pendingTransactions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket().txIds()).toEqual([txId, txId, txId]);
  });

  it("resnapshot clears store and reloads", async () => {
    const { store } = await loadedStore();
    const { client, server, sockets, socket } = newClient(
      store,
      pagedServer([page([{ entity: "member", rows: [member] }, ...projectRows("p1", "WEB")], { object: W, syncId: 20 })]),
    );
    await client.start();
    expect(server.requests).toEqual([]); // the store already had a cursor
    socket().open();
    const txId = client.mutate([updateOp("i-p1", "Kept")]);

    socket().receive({ t: "resnapshot" });
    expect(client.status).toBe("offline"); // waiting to reconnect
    expect(store.lastSyncIds).toEqual({});
    expect(store.projects.size).toBe(0);
    expect(sockets[0]!.closedWith).toBe(1000);

    await vi.advanceTimersByTimeAsync(250);
    await flush();
    expect(server.requests.map((r) => r.cursor)).toEqual([null]);
    expect(client.loadProgress).toEqual({ pages: 1, done: true });
    expect(store.lastSyncIds).toEqual({ [W]: 20 });
    expect(store.issues.has("i-p2")).toBe(false);
    // The outbox survives a resnapshot.
    expect(store.issues.get("i-p1")).toMatchObject({ title: "Kept", pending: true });
    expect(sockets).toHaveLength(2);
    await goLive(socket(), 20, ["p1"]);
    expect(socket().messages()).toEqual([
      { t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 20 },
      { t: "tx", tx: { id: txId, projectId: "p1", ops: [updateOp("i-p1", "Kept")] } },
    ]);
  });

  it("4401 calls onSignedOut", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket, onSignedOut, onRemoved } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    socket().serverClose(4401);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1); // no reconnect
    expect(client.status).toBe("offline");
  });

  it("4403 calls onRemoved", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket, onSignedOut, onRemoved } = newClient(store);
    await client.start();
    socket().open();

    socket().serverClose(4403);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onRemoved).toHaveBeenCalledOnce();
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(client.status).toBe("offline");
  });

  it("pulls only on upTo with more", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });

    socket().receive({ t: "changes", changes: [change({ syncId: 11, data: { title: "Eleven" } })], more: true, upTo: 260 });
    expect(socket().messages().slice(1)).toEqual([{ t: "pull", after: 260 }]);
    expect(store.lastSyncIds).toEqual({ [W]: 260 });

    // The last batch: upTo without more. Its changes were all filtered out, and the cursor still moves.
    socket().receive({ t: "changes", changes: [], more: false, upTo: 510 });
    expect(socket().messages().slice(1)).toEqual([{ t: "pull", after: 260 }]);
    expect(store.lastSyncIds).toEqual({ [W]: 510 });
    expect(store.issues.get("i-p1")?.title).toBe("Eleven");
  });

  it("byte-split part without upTo does not pull", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });

    socket().receive({
      t: "changes",
      changes: [change({ syncId: 11, data: { title: "A" } }), change({ syncId: 12, data: { title: "B" } })],
      more: true,
    });
    expect(socket().messages()).toEqual([{ t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 10 }]);
    expect(store.lastSyncIds).toEqual({ [W]: 12 });

    socket().receive({ t: "changes", changes: [change({ syncId: 13, data: { title: "C" } })], more: true, upTo: 260 });
    expect(socket().messages().slice(1)).toEqual([{ t: "pull", after: 260 }]);
    expect(store.issues.get("i-p1")?.title).toBe("C");
  });

  it("fan-out advances the cursor to the highest syncId", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    socket().receive({
      t: "changes",
      changes: [
        change({ syncId: 12, data: { title: "Twelve" } }),
        change({ syncId: 15, entityId: "i-p2", projectId: "p2", data: { title: "Fifteen" } }),
      ],
      more: false,
    });

    expect(store.lastSyncIds).toEqual({ [W]: 15 });
    expect(store.issues.get("i-p1")?.title).toBe("Twelve");
    expect(store.issues.get("i-p2")?.title).toBe("Fifteen");
    expect(socket().messages()).toEqual([{ t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 10 }]);
  });

  it("ack confirms and drops the tx from the outbox", async () => {
    const { store, persistence } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    const newId = uuidv7();
    const txId = client.mutate([{ kind: "issue.create", issueId: newId, projectId: "p1", title: "Fresh" }]);
    await settle(persistence);
    expect((await outboxInDb()).map((t) => t.id)).toEqual([txId]);
    expect(store.issues.get(newId)).toMatchObject({ key: null, pending: true });

    socket().receive({ t: "ack", txId, syncId: 11, created: [{ issueId: newId, key: "WEB-7" }] });

    expect(store.issues.get(newId)).toMatchObject({ key: "WEB-7", pending: false });
    expect(store.pendingTransactions()).toEqual([]);
    await settle(persistence);
    expect(await outboxInDb()).toEqual([]);
  });

  it("mutate throws on mixed projects and nothing is applied", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    expect(() => client.mutate([updateOp("i-p1", "A"), updateOp("i-p2", "B")])).toThrow(/project/);
    expect(() =>
      client.mutate([{ kind: "issue.create", issueId: "i-x", projectId: "p1", title: "X" }, updateOp("i-p2", "B")]),
    ).toThrow(/project/);
    // An update of an issue the store does not have.
    expect(() => client.mutate([updateOp("nope", "A")])).toThrow(/nope/);
    // A frame over TX_MAX_BYTES: 4 descriptions of 100,000 two-byte characters (400,000 UTF-16 units).
    const description = "é".repeat(100_000);
    expect(() =>
      client.mutate([1, 2, 3, 4].map(() => ({ kind: "issue.update" as const, issueId: "i-p1", patch: { description } }))),
    ).toThrow(/bytes/);
    // More title and description text than the server indexes in one change (final review A-I2): one issue's text is
    // at most ISSUE_INDEXED_MAX_BYTES; several ops share TX_MAX_INDEXED_BYTES_SEVERAL.
    expect(() => client.mutate([{ kind: "issue.update", issueId: "i-p1", patch: { description: "x".repeat(ISSUE_INDEXED_MAX_BYTES) } }])).toThrow(new RegExp(`at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes`));
    const share = "y".repeat(TX_MAX_INDEXED_BYTES_SEVERAL / 2);
    expect(() =>
      client.mutate([
        { kind: "issue.create", issueId: uuidv7(), projectId: "p1", title: "X", description: share },
        { kind: "issue.update", issueId: "i-p1", patch: { description: share } },
      ]),
    ).toThrow(/transaction of several ops/);

    expect(store.pendingTransactions()).toEqual([]);
    expect(store.issues.get("i-p1")).toMatchObject({ title: "Old title", description: "", pending: false });
    expect(store.issues.get("i-p2")?.title).toBe("Old title");
    expect(store.issues.has("i-x")).toBe(false);
    expect(socket().txIds()).toEqual([]);
  });

  it("visibility with a new project backfills it", async () => {
    const { store } = await loadedStore();
    const backfill = [
      page(projectRows("p3", "OPS", []), { object: W, syncId: 12, nextCursor: "b1" }),
      page([{ entity: "issue", rows: [issue("i-p3", "p3", { number: 4 })] }]),
    ];
    const { client, server, socket } = newClient(
      store,
      new FakeServer((q) => (q.cursor === null ? backfill[0]! : backfill[1]!)),
    );
    await client.start();
    await goLive(socket(), 12);

    // p5's row does not come back (the snapshot route ignores a project the caller cannot see yet).
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3", "p5"] });
    await flush();

    expect(server.requests).toEqual([
      { path: `/api/w/${W}/snapshot`, cursor: null, projects: ["p3", "p5"] },
      { path: `/api/w/${W}/snapshot`, cursor: "b1", projects: ["p3", "p5"] },
    ]);
    expect(store.issues.get("i-p3")).toMatchObject({ key: "OPS-4" });
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
    expect(store.lastSyncIds).toEqual({ [W]: 12 });
    expect(client.status).toBe("live");
  });

  it("changes during a backfill are applied after its pages", async () => {
    const { store } = await loadedStore();
    const pageOne = deferred<SnapshotPage>();
    const { client, socket } = newClient(
      store,
      new FakeServer((q) =>
        q.cursor === null
          ? pageOne.promise
          : page([{ entity: "issue", rows: [issue("i-p3", "p3", { title: "Thirteen" })] }]),
      ),
    );
    await client.start();
    await goLive(socket(), 10);
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });

    socket().receive({
      t: "changes",
      changes: [
        change({ syncId: 11, entityId: "i-p3", projectId: "p3", data: { title: "Eleven" } }),
        change({ syncId: 12, data: { title: "P1 now" } }),
        change({ syncId: 14, entityId: "i-p3", projectId: "p3", data: { description: "Fourteen" } }),
      ],
      more: false,
    });
    // Other projects' changes apply at once; the cursor advances past the buffered ones too.
    expect(store.issues.get("i-p1")?.title).toBe("P1 now");
    expect(store.issues.has("i-p3")).toBe(false);
    expect(store.lastSyncIds).toEqual({ [W]: 14 });

    pageOne.resolve(page(projectRows("p3", "OPS", []), { object: W, syncId: 13, nextCursor: "b1" }));
    await flush();

    // 11 is older than the pages (syncId 13) and is not replayed over them; 14 is.
    expect(store.issues.get("i-p3")).toMatchObject({ title: "Thirteen", description: "Fourteen" });
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
    expect(store.lastSyncIds).toEqual({ [W]: 14 });
  });

  it("catch-up below a finished backfill's syncId is dropped", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(
      store,
      new FakeServer(() =>
        page(projectRows("p3", "OPS", [issue("i-p3", "p3", { title: "Thirteen" })]), { object: W, syncId: 13 }),
      ),
    );
    await client.start();
    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush(); // the backfill finishes while catch-up is still at 10
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });

    socket().receive({
      t: "changes",
      changes: [
        change({ syncId: 12, entityId: "i-p3", projectId: "p3", data: { title: "Twelve" } }),
        change({ syncId: 14, entityId: "i-p3", projectId: "p3", data: { description: "Fourteen" } }),
      ],
      more: false,
      upTo: 14,
    });

    expect(store.issues.get("i-p3")).toMatchObject({ title: "Thirteen", description: "Fourteen" });
  });

  it("interrupted backfill restarts after reconnect", async () => {
    const { store } = await loadedStore();
    const pageTwo = deferred<SnapshotPage>();
    let attempt = 0;
    const { client, server, sockets, socket } = newClient(
      store,
      new FakeServer((q) => {
        if (q.cursor === null) {
          attempt++;
          // The restarted backfill's first request fails once and is retried on the backoff.
          if (attempt === 2) return 503;
          return page(projectRows("p3", "OPS", []), { object: W, syncId: 12, nextCursor: "b1" });
        }
        return attempt === 1 ? pageTwo.promise : page([{ entity: "issue", rows: [issue("i-p3", "p3")] }]);
      }),
    );
    await client.start();
    await goLive(socket(), 12);
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    expect(server.requests.map((r) => r.cursor)).toEqual([null, "b1"]);

    socket().serverClose(1006);
    pageTwo.resolve(page([{ entity: "issue", rows: [issue("i-p3", "p3", { title: "Too late" })] }]));
    await flush();
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2"] });
    expect(store.issues.has("i-p3")).toBe(false);

    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    await goLive(socket(), 12, ["p1", "p2", "p3"]);
    await flush();
    expect(server.requests.map((r) => r.cursor)).toEqual([null, "b1", null]);
    await vi.advanceTimersByTimeAsync(250);
    await flush();

    expect(server.requests.map((r) => r.cursor)).toEqual([null, "b1", null, null, "b1"]);
    expect(store.issues.get("i-p3")).toMatchObject({ title: "Old title", key: "OPS-1" });
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
  });

  it("visibility without a project drops its rows", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    client.mutate([updateOp("i-p2", "Never sent")]);
    const kept = client.mutate([updateOp("i-p1", "Kept")]);

    socket().receive({ t: "visibility", projectIds: ["p1"] });

    expect(store.projects.has("p2")).toBe(false);
    expect(store.issues.has("i-p2")).toBe(false);
    expect(store.workflowStates.has("s-p2")).toBe(false);
    expect(store.loadedProjects).toEqual({ [W]: ["p1"] });
    expect(store.pendingTransactions().map((t) => t.id)).toEqual([kept]);
    expect(store.issues.get("i-p1")?.title).toBe("Kept");
  });

  it("visibility during a backfill", async () => {
    const { store } = await loadedStore();
    const pageTwo = deferred<SnapshotPage>();
    const { client, server, socket } = newClient(
      store,
      new FakeServer((q) =>
        q.cursor === null
          ? page(
              [
                { entity: "project", rows: [project("p3", "OPS"), project("p4", "DOC")] },
                { entity: "workflow_state", rows: [state("s-p3", "p3"), state("s-p4", "p4")] },
              ],
              { object: W, syncId: 12, nextCursor: "b1" },
            )
          : q.cursor === "b1"
            ? pageTwo.promise
            : page([{ entity: "issue", rows: [issue("i-p3b", "p3", { number: 2 })] }]),
      ),
    );
    await client.start();
    await goLive(socket(), 12);

    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3", "p4"] });
    await flush();
    expect(store.projects.has("p4")).toBe(true);
    // The same set again: the backfill already covers p3 and p4.
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3", "p4"] });
    await flush();
    expect(server.requests).toHaveLength(2);

    // p4 is removed while its backfill is in flight.
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    expect(store.projects.has("p4")).toBe(false);
    expect(store.workflowStates.has("s-p4")).toBe(false);

    // The in-flight page still carries p4 rows; they are not kept. Later pages ask for p3 only.
    pageTwo.resolve(
      page([{ entity: "issue", rows: [issue("i-p3", "p3"), issue("i-p4", "p4")] }], { nextCursor: "b2" }),
    );
    await flush();
    expect(server.requests.map((r) => [r.cursor, r.projects])).toEqual([
      [null, ["p3", "p4"]],
      ["b1", ["p3", "p4"]],
      ["b2", ["p3"]],
    ]);
    expect(store.issues.has("i-p4")).toBe(false);
    expect(store.issues.get("i-p3b")).toMatchObject({ key: "OPS-2" });
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
  });

  it("keep-alive pings every KEEPALIVE_MS and ignores the pong", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(socket().sent.filter((s) => s === KEEPALIVE_PING)).toHaveLength(1);
    socket().receive(KEEPALIVE_PONG);
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
    expect(socket().sent.filter((s) => s === KEEPALIVE_PING)).toHaveLength(2);

    expect(client.status).toBe("live");
    expect(socket().closedWith).toBeNull();
  });

  describe("losing the network", () => {
    const setOnLine = (value: boolean) => vi.spyOn(navigator, "onLine", "get").mockReturnValue(value);
    const fire = (type: "offline" | "online") => window.dispatchEvent(new Event(type));

    it("the offline event drops the connection and waits for online", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      const first = socket();

      setOnLine(false);
      fire("offline");
      expect(client.status).toBe("offline");
      expect(first.closedWith).not.toBeNull();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(sockets).toHaveLength(1);
      expect(client.status).toBe("offline");

      const id = client.mutate([updateOp("i-p1", "Edited offline")]);
      setOnLine(true);
      fire("online");
      expect(sockets).toHaveLength(2); // at once, not after the backoff
      await goLive(socket(), 10);
      expect(client.status).toBe("live");
      expect(socket().txIds()).toEqual([id]);
    });

    it("the online event connects now instead of waiting for the backoff", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      socket().serverClose(1006);
      expect(client.status).toBe("offline");
      expect(sockets).toHaveLength(1);

      fire("online");
      expect(sockets).toHaveLength(2);
      // The timer it replaced does not open a third socket (within the new socket's own open deadline).
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      expect(sockets).toHaveLength(2);
    });

    it("the online event does nothing while a connection is open", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);

      fire("online");

      expect(sockets).toHaveLength(1);
      expect(client.status).toBe("live");
    });

    it("a tx with no reply for LIVENESS_TIMEOUT_MS shows offline and reconnects", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);

      client.mutate([updateOp("i-p1", "Into the void")]);
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      expect(client.status).toBe("live");
      await vi.advanceTimersByTimeAsync(1);
      expect(client.status).toBe("offline");
      expect(socket().closedWith).not.toBeNull();
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets).toHaveLength(2);
    });

    it("a reply before the deadline keeps the connection", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);

      const id = client.mutate([updateOp("i-p1", "Answered")]);
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1000);
      socket().receive({ t: "ack", txId: id, syncId: 11 });
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS * 2);

      expect(client.status).toBe("live");
      expect(sockets).toHaveLength(1);
    });

    it("the resend after caught-up is under the deadline too", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      client.mutate([updateOp("i-p1", "Pending")]);
      socket().serverClose(1006);
      await vi.advanceTimersByTimeAsync(250);
      await goLive(socket(), 10);
      expect(socket().txIds()).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS);

      expect(client.status).toBe("offline");
      expect(sockets).toHaveLength(2);
    });

    it("a keep-alive ping with no pong restarts the connection", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);

      await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
      expect(client.status).toBe("live");
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS);

      expect(client.status).toBe("offline");
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets).toHaveLength(2);
    });

    it("a keep-alive ping with a pong keeps the connection", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);

      await vi.advanceTimersByTimeAsync(KEEPALIVE_MS);
      socket().receive(KEEPALIVE_PONG);
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS * 2);

      expect(client.status).toBe("live");
      expect(sockets).toHaveLength(1);
    });

    it("stop removes the listeners it added", async () => {
      const { store } = await loadedStore();
      const added = vi.spyOn(window, "addEventListener");
      const removed = vi.spyOn(window, "removeEventListener");
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      const listener = (type: string) => added.mock.calls.find((c) => c[0] === type)?.[1];
      expect(listener("online")).toBeTypeOf("function");
      expect(listener("offline")).toBeTypeOf("function");

      client.stop();

      expect(removed).toHaveBeenCalledWith("online", listener("online"));
      expect(removed).toHaveBeenCalledWith("offline", listener("offline"));
      fire("online");
      expect(sockets).toHaveLength(1);
    });

    it("the rate-limit retry resend is under the deadline too", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      const txId = client.mutate([updateOp("i-p1", "Slow down")]);
      socket().receive({ t: "reject", txId, code: "rate_limited", message: "slow down" }); // the reply clears the deadline
      await vi.advanceTimersByTimeAsync(250);
      expect(socket().txIds()).toEqual([txId, txId]);
      expect(client.status).toBe("live");

      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS);

      expect(client.status).toBe("offline");
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets).toHaveLength(2);
    });

    it("a send whose buffer keeps draining is not restarted", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      // A long description on a slow uplink: 800 KB still queued when the frame is sent, draining 50 KB
      // every 5 s, so well past both the liveness deadline (10 s) and the transaction's own (70 s).
      socket().bufferedAmount = 800_000;
      const txId = client.mutate([updateOp("i-p1", "A long one")]);
      while (socket().bufferedAmount > 0) {
        await vi.advanceTimersByTimeAsync(5000);
        socket().bufferedAmount = Math.max(0, socket().bufferedAmount - 50_000);
      }
      expect(client.status).toBe("live");
      expect(sockets).toHaveLength(1);
      expect(socket().txIds()).toEqual([txId]);
      // Answered: both deadlines are cleared.
      socket().receive({ t: "ack", txId, syncId: 11 });
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS * 2);
      expect(sockets).toHaveLength(1);
    });

    it("a buffer that empties just before the deadline gets one more period for the answer", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      socket().bufferedAmount = 300_000;
      const txId = client.mutate([updateOp("i-p1", "Just made it")]);
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      socket().bufferedAmount = 0; // the last bytes left just before the deadline
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      expect(client.status).toBe("live");
      socket().receive({ t: "ack", txId, syncId: 11 });
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS * 2);
      expect(sockets).toHaveLength(1);
    });

    it("a send whose buffer stops draining is restarted at the deadline", async () => {
      const { store } = await loadedStore();
      const { client, sockets, socket } = newClient(store);
      await client.start();
      await goLive(socket(), 10);
      socket().bufferedAmount = 800_000;
      client.mutate([updateOp("i-p1", "Stuck")]);
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      socket().bufferedAmount = 600_000; // it moved: one more period
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS);
      expect(client.status).toBe("live");
      await vi.advanceTimersByTimeAsync(1); // the re-armed deadline: no progress in its period
      expect(client.status).toBe("offline");
      await vi.advanceTimersByTimeAsync(250);
      expect(sockets).toHaveLength(2);
    });

    it("online during the first-load retry wait starts no second attempt", async () => {
      const { store } = await newStore();
      let failed = false;
      const { client, server, sockets, socket } = newClient(
        store,
        new FakeServer((q) => {
          if (!failed) {
            failed = true;
            return 503;
          }
          return q.cursor === null
            ? page([{ entity: "member", rows: [member] }, ...projectRows("p1", "WEB")], { object: W, syncId: 10 })
            : 404;
        }),
      );
      void client.start();
      await flush();
      expect(client.status).toBe("offline"); // waiting out the backoff, the attempt still running

      fire("online");
      // Past the replaced retry wait, within the new socket's open deadline.
      await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
      await flush();

      expect(server.requests.map((r) => r.cursor)).toEqual([null, null]); // the failed one, then one load
      expect(sockets).toHaveLength(1);
      expect(client.loadProgress).toEqual({ pages: 1, done: true });
      expect(store.lastSyncIds).toEqual({ [W]: 10 });
      await goLive(socket(), 10);
      expect(client.status).toBe("live");
      fire("online"); // a duplicate while open
      expect(sockets).toHaveLength(1);
    });

    it("a duplicate online while the socket is connecting is a no-op", async () => {
      const { store } = await loadedStore();
      const { client, sockets } = newClient(store);
      await client.start();
      expect(client.status).toBe("connecting");

      fire("online");

      expect(sockets).toHaveLength(1);
    });
  });

  it("a failed snapshot page is retried from its cursor", async () => {
    const { store } = await newStore();
    let failed = false;
    const { client, server, sockets } = newClient(
      store,
      new FakeServer((q) => {
        if (q.cursor === null) return page([{ entity: "member", rows: [member] }], { object: W, syncId: 7, nextCursor: "c1" });
        if (!failed) {
          failed = true;
          return 503;
        }
        return page(projectRows("p1", "WEB"));
      }),
    );

    void client.start();
    await flush();
    expect(server.requests.map((r) => r.cursor)).toEqual([null, "c1"]);
    expect(client.status).toBe("offline");
    expect(sockets).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(250);
    await flush();
    expect(server.requests.map((r) => r.cursor)).toEqual([null, "c1", "c1"]);
    expect(client.loadProgress).toEqual({ pages: 2, done: true });
    expect(store.lastSyncIds).toEqual({ [W]: 7 });
    expect(sockets).toHaveLength(1);
  });

  it("reconnect backoff doubles to 10 s and resets on caught-up", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0); // the shortest jittered wait: half the ceiling
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    socket().serverClose(1006);

    for (const ms of [125, 250, 500, 1000, 2000, 4000, 5000, 5000]) {
      const before = sockets.length;
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(sockets).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(before + 1);
      socket().serverClose(1006);
    }

    await vi.advanceTimersByTimeAsync(5000);
    await goLive(socket(), 10);
    socket().serverClose(1006);
    const before = sockets.length;
    await vi.advanceTimersByTimeAsync(125);
    expect(sockets).toHaveLength(before + 1);
  });

  it("HTTP 401 and 403 from the snapshot and backfill routes end the session", async () => {
    const base = workspaceId;
    for (const status of [401, 403]) {
      workspaceId = base + "-" + status; // a fresh database each round
      // First load.
      const first = newClient((await newStore()).store, new FakeServer(() => status));
      await first.client.start();
      expect(first.sockets).toHaveLength(0);
      expect(first.client.status).toBe("offline");

      // Backfill.
      const { store } = await loadedStore();
      const second = newClient(store, new FakeServer(() => status));
      await second.client.start();
      await goLive(second.socket(), 10);
      second.socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
      await flush();
      expect(second.client.status).toBe("offline");
      expect(second.socket().closedWith).toBe(1000);

      for (const c of [first, second]) {
        expect(c.onSignedOut).toHaveBeenCalledTimes(status === 401 ? 1 : 0);
        expect(c.onRemoved).toHaveBeenCalledTimes(status === 403 ? 1 : 0);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(first.sockets).toHaveLength(0);
      expect(second.sockets).toHaveLength(1);
    }
  });

  it("a restarted backfill drops rows that left the project between attempts", async () => {
    const { store } = await loadedStore();
    const pageTwo = deferred<SnapshotPage>();
    let attempt = 0;
    const { client, sockets, socket } = newClient(
      store,
      new FakeServer((q) => {
        if (q.cursor === null) {
          attempt++;
          // Between the attempts, state s-p3old was deleted and issue i-moved left p3.
          const states = attempt === 1 ? [state("s-p3", "p3"), state("s-p3old", "p3")] : [state("s-p3", "p3")];
          const issues = attempt === 1 ? [issue("i-moved", "p3", { number: 2 })] : [];
          return page(
            [
              { entity: "project", rows: [project("p3", "OPS")] },
              { entity: "workflow_state", rows: states },
              { entity: "issue", rows: issues },
            ],
            { object: W, syncId: attempt === 1 ? 12 : 15, nextCursor: "b1" },
          );
        }
        return attempt === 1 ? pageTwo.promise : page([{ entity: "issue", rows: [issue("i-p3", "p3")] }]);
      }),
    );
    await client.start();
    await goLive(socket(), 12);
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    expect(store.workflowStates.has("s-p3old")).toBe(true);
    // A pending edit of the project survives the restart.
    const pendingTx = client.mutate([updateOp("i-moved", "Mine")]);

    socket().serverClose(1006); // interrupted on page 2
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    await goLive(socket(), 15, ["p1", "p2", "p3"]);
    await flush();

    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
    expect(store.workflowStates.has("s-p3old")).toBe(false);
    expect(store.issues.has("i-moved")).toBe(false);
    expect(store.issues.get("i-p3")).toMatchObject({ key: "OPS-1" });
    expect(store.workflowStates.has("s-p3")).toBe(true);
    expect(store.pendingTransactions().map((t) => t.id)).toEqual([pendingTx]);
    // Other projects' rows are untouched.
    expect(store.issues.get("i-p1")).toMatchObject({ key: "WEB-1" });
  });

  it("a tx another tab settled is dropped at caught-up, not resent", async () => {
    // Tab B made X and Y; tab A opened and adopted both; then B got X rejected and rolled it back.
    const tabB = await loadedStore();
    const x = { id: "tx-x", projectId: "p1", ops: [updateOp("i-p1", "Rolled back in B")] };
    const y = { id: "tx-y", projectId: "p2", ops: [updateOp("i-p2", "Still open")] };
    tabB.store.applyLocal(x);
    tabB.store.applyLocal(y);
    await settle(tabB.persistence);

    const tabA = await newStore();
    expect(tabA.store.pendingTransactions().map((t) => t.id)).toEqual(["tx-x", "tx-y"]);
    tabB.store.rollback("tx-x");
    await settle(tabB.persistence);

    const { client, socket, onReject } = newClient(tabA.store);
    await client.start();
    await goLive(socket(), 10);

    // X: dropped without a resend or a toast. Y, still in the shared outbox: resent as before.
    expect(socket().txIds()).toEqual(["tx-y"]);
    expect(onReject).not.toHaveBeenCalled();
    expect(tabA.store.pendingTransactions().map((t) => t.id)).toEqual(["tx-y"]);
    expect(tabA.store.issues.get("i-p1")).toMatchObject({ title: "Old title", pending: false });
    expect(tabA.store.issues.get("i-p2")).toMatchObject({ title: "Still open", pending: true });
    expect(client.status).toBe("live");
  });

  it("a tx whose own outbox write failed is resent at caught-up, not dropped", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { store, persistence } = await loadedStore();
    const { client, sockets, socket, onReject } = newClient(store);
    await client.start();
    socket().open();
    socket().receive({ t: "visibility", projectIds: ["p1", "p2"] });

    // The write fails, and so does its retry at the first caught-up.
    persistence.failPuts.count = 2;
    const txId = client.mutate([updateOp("i-p1", "Not saved")]);
    await flush();
    expect(errors).toHaveBeenCalledWith("filigree: local store write failed", expect.any(Error));
    expect(await outboxInDb()).toEqual([]);

    socket().receive({ t: "changes", changes: [], more: false, upTo: 10 });
    socket().receive({ t: "caught-up", syncId: 10 });
    await flush();

    // Missing from IndexedDB, but no other tab can have settled it: kept and resent, no toast.
    expect(socket().txIds()).toEqual([txId]);
    expect(store.pendingTransactions().map((t) => t.id)).toEqual([txId]);
    expect(store.issues.get("i-p1")).toMatchObject({ title: "Not saved", pending: true });
    expect(onReject).not.toHaveBeenCalled();
    expect(await outboxInDb()).toEqual([]);
    expect(errors).toHaveBeenCalledTimes(2);

    // The next caught-up retries the write again, which now succeeds; the tx is resent once more.
    socket().serverClose(1006);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
    await goLive(socket(), 10);
    expect(socket().txIds()).toEqual([txId]);
    expect((await outboxInDb()).map((t) => t.id)).toEqual([txId]);
  });
});

describe("a socket refused before it opened", () => {
  // A browser reports a refused upgrade (HTTP 401 or 403) only as close code 1006, before any `open`.
  it("checks access, and a signed-out answer ends the session with no further socket", async () => {
    const { store } = await loadedStore();
    const checkAccess = vi.fn(async () => "signed-out" as const);
    const { client, sockets, socket, onSignedOut, onRemoved } = newClient(store, undefined, { checkAccess });
    await client.start();

    socket().serverClose(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(checkAccess).toHaveBeenCalledOnce();
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(client.status).toBe("offline");
  });

  it("a removed answer leaves the workspace", async () => {
    const { store } = await loadedStore();
    const checkAccess = vi.fn(async () => "removed" as const);
    const { client, sockets, socket, onSignedOut, onRemoved } = newClient(store, undefined, { checkAccess });
    await client.start();

    socket().serverClose(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onRemoved).toHaveBeenCalledOnce();
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  });

  it("an unknown answer or a failed check keeps the backoff, one check per attempt", async () => {
    const { store } = await loadedStore();
    const checkAccess = vi
      .fn<() => Promise<"signed-out" | "removed" | "member" | "unknown">>()
      .mockResolvedValueOnce("unknown")
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValue("member");
    const { client, sockets, socket, onSignedOut, onRemoved } = newClient(store, undefined, { checkAccess });
    await client.start();

    socket().serverClose(1006);
    await flush();
    expect(checkAccess).toHaveBeenCalledTimes(1);
    expect(client.status).toBe("offline");
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);

    socket().serverClose(1006);
    await flush();
    expect(checkAccess).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(sockets).toHaveLength(3);

    // A socket that opened and then dropped is a network failure: no check, just the backoff.
    await goLive(socket(), 10);
    socket().serverClose(1006);
    await flush();
    expect(checkAccess).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(4);
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
  });

  it("an access check that hangs gives up after 10 s and keeps the backoff", async () => {
    const { store } = await loadedStore();
    const checkAccess = vi.fn<() => Promise<"signed-out" | "removed" | "member" | "unknown">>(
      () => new Promise(() => undefined),
    );
    const { client, sockets, socket } = newClient(store, undefined, { checkAccess });
    await client.start();

    socket().serverClose(1006);
    await flush();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000 + 250);
    expect(sockets).toHaveLength(2);
    expect(checkAccess).toHaveBeenCalledOnce();
  });
});

describe("after a deploy changed the protocol", () => {
  /** A change of an entity this bundle does not know, as a newer server would send it. */
  const unknownChange = { ...change({ syncId: 11, data: { name: "x" } }), entity: "widget", entityId: "w1", projectId: null };

  it("snapshot requests carry the protocol version", async () => {
    const { store } = await newStore();
    const { client, server } = newClient(store, pagedServer([fullSnapshot()]));
    await client.start();
    expect(server.protocols).toEqual([String(PROTOCOL_VERSION)]);
  });

  it("CLOSE_UPDATE_REQUIRED stops and asks for a reload, keeping unsent edits", async () => {
    const { store, persistence } = await loadedStore();
    const { client, sockets, socket, onSignedOut, onRemoved, onUpdateRequired } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    const txId = client.mutate([updateOp("i-p1", "Typed before the deploy")]);

    socket().serverClose(CLOSE_UPDATE_REQUIRED);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(client.status).toBe("offline");
    // The edit stays, and so does its outbox entry: it is resent after the reload.
    expect(store.pendingTransactions().map((t) => t.id)).toEqual([txId]);
    await settle(persistence);
    expect((await outboxInDb()).map((t) => t.id)).toEqual([txId]);
  });

  it("a 426 from the snapshot route asks for a reload, with no retry", async () => {
    const { store } = await newStore();
    const { client, server, sockets, onUpdateRequired } = newClient(store, new FakeServer(() => 426));
    await client.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(1);
    expect(sockets).toHaveLength(0);
    expect(client.status).toBe("offline");
  });

  it("a 426 on a backfill page asks for a reload", async () => {
    const { store } = await loadedStore();
    const { client, server, socket, onUpdateRequired } = newClient(store, new FakeServer(() => 426));
    await client.start();
    await goLive(socket(), 10);

    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(1);
    expect(client.status).toBe("offline");
  });

  it("an unparseable server message asks for a reload, and the cursor stays", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { store } = await loadedStore();
    const { client, sockets, socket, onUpdateRequired } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    socket().receive(JSON.stringify({ t: "changes", changes: [unknownChange], more: false }));
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(store.lastSyncIds[W]).toBe(10);
    expect(sockets).toHaveLength(1);
    expect(client.status).toBe("offline");
    expect(errors).toHaveBeenCalledWith("filigree: unreadable sync message", expect.anything());
  });

  it("an unparseable snapshot page asks for a reload, with no retry", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { store } = await newStore();
    const newer = { ...fullSnapshot(), entities: [{ entity: "widget", rows: [{ id: "w1" }] }] } as unknown as SnapshotPage;
    const { client, server, sockets, onUpdateRequired } = newClient(store, new FakeServer(() => newer));
    await client.start();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(onUpdateRequired).toHaveBeenCalledOnce();
    expect(server.requests).toHaveLength(1);
    expect(sockets).toHaveLength(0);
    expect(store.lastSyncIds[W]).toBeUndefined();
    expect(errors).toHaveBeenCalledWith("filigree: unreadable snapshot page", expect.anything());
  });

  it("a snapshot answer that is not JSON (a captive portal's page) is retried, not a reload", async () => {
    const { store } = await newStore();
    const server = new FakeServer(() => fullSnapshot());
    const real = server.fetch;
    let portal = true;
    Object.defineProperty(server, "fetch", {
      value: (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (!portal) return real(input, init);
        portal = false;
        return { ok: true, status: 200, json: async () => JSON.parse("<html>portal</html>") as unknown } as Response;
      }) as typeof fetch,
    });
    const { client, sockets, onUpdateRequired } = newClient(store, server);
    void client.start();
    await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1); // the retry, within the socket's open deadline

    expect(onUpdateRequired).not.toHaveBeenCalled();
    expect(store.lastSyncIds[W]).toBeDefined();
    expect(sockets).toHaveLength(1);
  });
});

describe("snapshot answers other than 401/403", () => {
  it("400 restarts from page 1", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { store } = await newStore();
    let attempt = 0;
    // Attempt 1's page 1 holds project p9; its page 2 (cursor c1) is refused (a cursor from before a
    // deploy). Attempt 2 starts over: p9 has gone meanwhile.
    const server = new FakeServer((q) => {
      if (q.cursor === null) {
        attempt++;
        const rows = attempt === 1 ? [{ entity: "member" as const, rows: [member] }, ...projectRows("p9", "OLD")] : [{ entity: "member" as const, rows: [member] }];
        return page(rows, { object: W, syncId: 7 + attempt, nextCursor: "c1" });
      }
      return attempt === 1 ? 400 : page([...projectRows("p1", "WEB"), ...projectRows("p2", "API")]);
    });
    const { client, sockets } = newClient(store, server);
    void client.start();
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();

    expect(server.requests.map((r) => r.cursor)).toEqual([null, "c1", null, "c1"]);
    expect(store.lastSyncIds).toEqual({ [W]: 9 });
    expect([...store.projects.keys()].sort()).toEqual(["p1", "p2"]);
    expect(store.issues.has("i-p9")).toBe(false);
    expect(client.loadProgress).toEqual({ pages: 2, done: true });
    expect(sockets).toHaveLength(1);
  });

  it("400 on a backfill page restarts that backfill from page 1", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { store } = await loadedStore();
    let attempt = 0;
    const server = new FakeServer((q) => {
      if (q.cursor === null) {
        attempt++;
        return page(projectRows("p3", "OPS", attempt === 1 ? [issue("i-old", "p3")] : []), { object: W, syncId: 10, nextCursor: "c1" });
      }
      return attempt === 1 ? 400 : page(projectRows("p3", "OPS", [issue("i-p3", "p3")]).filter((g) => g.entity === "issue"));
    });
    const { client, socket } = newClient(store, server);
    await client.start();
    await goLive(socket(), 10);
    socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    await vi.advanceTimersByTimeAsync(1000);
    await flush();

    expect(server.requests.map((r) => [r.cursor, r.projects])).toEqual([
      [null, ["p3"]],
      ["c1", ["p3"]],
      [null, ["p3"]],
      ["c1", ["p3"]],
    ]);
    expect(store.loadedProjects[W]).toContain("p3");
    expect(store.issues.has("i-p3")).toBe(true);
    expect(store.issues.has("i-old")).toBe(false);
    expect(client.status).toBe("live");
  });

  it("404 drops the object", async () => {
    // First load: the workspace object is gone, so the client leaves the workspace and stops.
    const first = newClient((await newStore()).store, new FakeServer(() => 404));
    await first.client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.onRemoved).toHaveBeenCalledOnce();
    expect(first.server.requests).toHaveLength(1);
    expect(first.sockets).toHaveLength(0);
    expect(first.client.status).toBe("offline");

    // Backfill: the same.
    workspaceId += "-backfill";
    const { store } = await loadedStore();
    const second = newClient(store, new FakeServer(() => 404));
    await second.client.start();
    await goLive(second.socket(), 10);
    second.socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.onRemoved).toHaveBeenCalledOnce();
    expect(second.server.requests).toHaveLength(1);
    expect(second.client.status).toBe("offline");
  });

  it("an unparseable body goes to update-required", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const wrongShape = { object: W, syncId: 1, entities: "none", nextCursor: null } as unknown as SnapshotPage;
    // A later first-load page.
    const first = newClient(
      (await newStore()).store,
      new FakeServer((q) => (q.cursor === null ? page([{ entity: "member", rows: [member] }], { object: W, syncId: 7, nextCursor: "c1" }) : wrongShape)),
    );
    await first.client.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.onUpdateRequired).toHaveBeenCalledOnce();
    expect(first.server.requests).toHaveLength(2);
    expect(first.sockets).toHaveLength(0);

    // A backfill page.
    workspaceId += "-backfill";
    const { store } = await loadedStore();
    const second = newClient(store, new FakeServer(() => wrongShape));
    await second.client.start();
    await goLive(second.socket(), 10);
    second.socket().receive({ t: "visibility", projectIds: ["p1", "p2", "p3"] });
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(second.onUpdateRequired).toHaveBeenCalledOnce();
    expect(second.server.requests).toHaveLength(1);
    expect(second.client.status).toBe("offline");
  });
});

describe("liveness deadlines", () => {
  it("a new socket that never opens is given up after LIVENESS_TIMEOUT_MS", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    expect(client.status).toBe("connecting");

    await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1);
    expect(client.status).toBe("connecting");
    await vi.advanceTimersByTimeAsync(1);
    expect(client.status).toBe("offline");
    expect(socket().closedWith).toBe(1000);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
  });

  it("a hello with no answer is given up after LIVENESS_TIMEOUT_MS", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    await vi.advanceTimersByTimeAsync(LIVENESS_TIMEOUT_MS - 1000);
    socket().open(); // a slow open: the deadline runs on, to the hello's answer
    expect(socket().messages()).toEqual([{ t: "hello", v: PROTOCOL_VERSION, object: W, lastSyncId: 10 }]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(client.status).toBe("offline");
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);
  });

  it("an answered hello keeps the connection", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    await vi.advanceTimersByTimeAsync(KEEPALIVE_MS - 1);
    expect(client.status).toBe("live");
    expect(sockets).toHaveLength(1);
  });

  it("other frames do not clear a tx's deadline; its own ack or reject does", async () => {
    const { store } = await loadedStore();
    const { client, sockets, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    // The link is alive (fan-out and pongs keep coming), but the tx is never answered.
    client.mutate([updateOp("i-p1", "Lost")]);
    let syncId = 10;
    const chatter = async (ms: number) => {
      for (let t = 0; t < ms; t += 5_000) {
        await vi.advanceTimersByTimeAsync(5_000);
        socket().receive({ t: "changes", changes: [change({ entityId: "i-p2", projectId: "p2", syncId: ++syncId, data: { title: `t${syncId}` } })], more: false });
        socket().receive(KEEPALIVE_PONG);
      }
    };
    await chatter(KEEPALIVE_MS + LIVENESS_TIMEOUT_MS - 5_000);
    expect(client.status).toBe("live");
    await chatter(5_000);
    expect(client.status).toBe("offline");
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(sockets).toHaveLength(2);

    // Answered: the ack clears it, and so does a reject.
    await goLive(socket(), syncId);
    const sent = socket().txIds();
    expect(sent).toHaveLength(1); // the lost tx, resent
    socket().receive({ t: "ack", txId: sent[0]!, syncId: syncId + 1 });
    const rejected = client.mutate([updateOp("i-p1", "Refused")]);
    socket().receive({ t: "reject", txId: rejected, code: "invalid", message: "no" });
    await chatter((KEEPALIVE_MS + LIVENESS_TIMEOUT_MS) * 2);
    expect(client.status).toBe("live");
    expect(sockets).toHaveLength(2);
  });
});

describe("Task 2.3", () => {
  it("attachment.remove goes in its attachment's project; attachment.add never goes on the socket", async () => {
    const { store } = await loadedStore();
    store.applyChanges(W, [
      {
        syncId: 11,
        txId: "upload",
        actor: { userId: "u2", via: null },
        entity: "attachment",
        entityId: "a1",
        projectId: "p2",
        action: "insert",
        data: { id: "a1", issueId: "i-p2", projectId: "p2", name: "a.png", contentType: "image/png", size: 1, uploaderId: "u2", createdAt: 1, removedAt: null },
      },
    ]);
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 11);

    client.mutate([{ kind: "attachment.remove", attachmentId: "a1" }]);
    const sent = socket().messages().flatMap((m) => (m.t === "tx" ? [m.tx] : []));
    expect(sent.map((t) => [t.projectId, t.ops[0]!.kind])).toEqual([["p2", "attachment.remove"]]);
    expect(store.attachments.has("a1")).toBe(false);

    expect(() => client.mutate([{ kind: "attachment.remove", attachmentId: "unknown" }])).toThrow(/not in the store/);
    expect(() =>
      client.mutate([{ kind: "attachment.add", attachmentId: uuidv7(), issueId: "i-p1", name: "a.png", contentType: "image/png", size: 1 }]),
    ).toThrow(/not accepted on the socket/);
    expect(store.pendingTransactions()).toHaveLength(1);
  });
});

describe("Task 2.2", () => {
  it("member and project ops are workspace transactions; member.remove never goes on the socket", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);

    const ops = [
      { kind: "member.setRole" as const, userId: "u2", role: "admin" as const },
      { kind: "project.create" as const, projectId: uuidv7(), key: "OPS", name: "Ops", visibility: "workspace" as const, color: "teal" as const },
      { kind: "project.update" as const, projectId: "p1", patch: { name: "Website" } },
      { kind: "project.setMembers" as const, projectId: "p2", userIds: [ME] },
    ];
    for (const op of ops) client.mutate([op]);
    const sent = socket().messages().flatMap((m) => (m.t === "tx" ? [m.tx] : []));
    expect(sent.map((t) => [t.projectId, t.ops[0]!.kind])).toEqual(ops.map((o) => [null, o.kind]));
    expect(store.projects.get("p1")?.name).toBe("Website");

    expect(() => client.mutate([{ kind: "member.remove", userId: "u2" }])).toThrow(/not accepted on the socket/);
    expect(store.pendingTransactions()).toHaveLength(4);
  });

  it("the snapshot and the socket name the user the store belongs to", async () => {
    const { store } = await newStore();
    const { client, server, socket } = newClient(store, pagedServer([fullSnapshot()]), { userId: ME });
    await client.start();
    expect(server.users).toEqual([ME]);
    expect(new URL(socket().url).searchParams.get("user")).toBe(ME);
  });

  it("a snapshot answered 401 (another user's session) ends the session as 4401 does", async () => {
    const { store } = await newStore();
    const { client, onSignedOut, sockets } = newClient(store, new FakeServer(() => 401), { userId: ME });
    await client.start();
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(0);
    expect(client.status).toBe("offline");
  });
});

describe("notifications (Task 2.4)", () => {
  const note = (id: string, over: Partial<Notification> = {}): Notification => ({
    id,
    createdAt: 100,
    projectId: "p1",
    issueId: "i-p1",
    kind: "assigned",
    actor: { userId: "u2", via: null },
    readAt: null,
    ...over,
  });
  const N1 = "01890a5d-ac96-774b-bcce-000000000001";

  /** A fetch that answers the notification list from `answer` (by cursor) and records each request. */
  function listServer(answer: (cursor: string | null) => NotificationPage | number | Promise<NotificationPage | number>) {
    const requests: { path: string; cursor: string | null; protocol: string | null; user: string | null }[] = [];
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://localhost");
      const headers = new Headers(init?.headers);
      requests.push({ path: url.pathname, cursor: url.searchParams.get("cursor"), protocol: headers.get(PROTOCOL_HEADER), user: headers.get(EXPECTED_USER_HEADER) });
      const reply = await answer(url.searchParams.get("cursor"));
      if (typeof reply === "number") return { ok: false, status: reply, json: async () => ({}) } as Response;
      return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(reply)) } as Response;
    }) as typeof fetch;
    return { requests, fetchFn };
  }

  it("a push is merged into the store without a request", async () => {
    const { store } = await loadedStore();
    const list = listServer(() => 500);
    const { client, socket } = newClient(store, undefined, { fetch: list.fetchFn });
    await client.start();
    await goLive(socket(), 10);
    socket().receive({ t: "notifications", unread: 1, items: [note(N1)] });
    expect(store.notifications.get(N1)).toMatchObject({ kind: "assigned", readAt: null });
    expect(store.unreadCount).toBe(1);
    socket().receive({ t: "notifications", unread: 0, read: [{ createdAt: 100, id: N1 }] });
    expect(store.notifications.get(N1)?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(0);
    expect(list.requests).toEqual([]);
  });

  it("loads the first page with the protocol and the user, then older pages from the cursor", async () => {
    const { store } = await loadedStore();
    const list = listServer((cursor) =>
      cursor === null
        ? { items: [note("n2", { createdAt: 200 })], nextCursor: "200:n2", unread: 4 }
        : { items: [note("n1")], nextCursor: null, unread: 4 },
    );
    const { client } = newClient(store, undefined, { fetch: list.fetchFn, userId: ME });
    await client.start();
    expect(client.notificationsState).toBe("idle");

    const first = client.loadNotifications();
    expect(client.notificationsState).toBe("loading");
    await first;
    expect(client.notificationsState).toBe("done");
    expect(store.unreadCount).toBe(4);
    await client.loadNotifications(true);
    await client.loadNotifications(true); // no older page left: no request
    expect(list.requests).toEqual([
      { path: `/api/w/${W}/notifications`, cursor: null, protocol: String(PROTOCOL_VERSION), user: ME },
      { path: `/api/w/${W}/notifications`, cursor: "200:n2", protocol: String(PROTOCOL_VERSION), user: ME },
    ]);
    expect([...store.notifications.keys()].sort()).toEqual(["n1", "n2"]);
  });

  it("a push that overtakes the first page keeps its unread count", async () => {
    const { store } = await loadedStore();
    const held = deferred<NotificationPage>();
    const list = listServer(() => held.promise);
    const { client, socket } = newClient(store, undefined, { fetch: list.fetchFn });
    await client.start();
    await goLive(socket(), 10);
    const loading = client.loadNotifications();
    socket().receive({ t: "notifications", unread: 3, items: [note(N1, { createdAt: 300 })] });
    held.resolve({ items: [note("n1")], nextCursor: null, unread: 2 });
    await loading;
    expect(store.unreadCount).toBe(3);
    expect(store.notifications.size).toBe(2);
  });

  it("a failed first page reads failed, 426 asks for a reload and 401 ends the session", async () => {
    const failing = await loadedStore();
    const a = newClient(failing.store, undefined, { fetch: listServer(() => 500).fetchFn });
    await a.client.start();
    await a.client.loadNotifications();
    expect(a.client.notificationsState).toBe("failed");
    expect(a.onSignedOut).not.toHaveBeenCalled();

    const b = newClient((await loadedStore()).store, undefined, { fetch: listServer(() => 426).fetchFn });
    await b.client.start();
    await b.client.loadNotifications();
    expect(b.onUpdateRequired).toHaveBeenCalledOnce();

    const c = newClient((await loadedStore()).store, undefined, { fetch: listServer(() => 401).fetchFn });
    await c.client.start();
    await c.client.loadNotifications();
    expect(c.onSignedOut).toHaveBeenCalledOnce();
  });

  it("notification.markRead is a workspace transaction, sent at once when live", async () => {
    const { store } = await loadedStore();
    const { client, socket } = newClient(store);
    await client.start();
    await goLive(socket(), 10);
    store.mergeNotifications({ unread: 1, items: [note(N1)] });
    client.mutate([{ kind: "notification.markRead", createdAt: 100, id: N1 }]);
    const sent = socket().messages().flatMap((m) => (m.t === "tx" ? [m.tx] : []));
    expect(sent.map((t) => [t.projectId, t.ops[0]!.kind])).toEqual([[null, "notification.markRead"]]);
    expect(store.unreadCount).toBe(0);
  });
});
