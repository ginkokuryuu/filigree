import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Node 26 has its own `localStorage` global (undefined without --localstorage-file, with a warning
// when read), which hides jsdom's. Put jsdom's in its place before session.ts reads it, without
// touching Node's getter.
vi.hoisted(() => {
  const { window } = (globalThis as unknown as { jsdom: { window: Window } }).jsdom;
  Object.defineProperty(globalThis, "localStorage", { value: window.localStorage, configurable: true, writable: true });
});
// Toasts are recorded, not rendered.
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn() }) }));

import { reaction } from "mobx";
import { toast } from "sonner";
import { databaseName, openPersistence } from "@/store/persist";
import { BACKOFF_MAX_MS, type WebSocketLike } from "@/sync/sync-client";
import { CACHE_KEY, me, meConfirmed, restoreSession, setMe, setServerUnreachable, type Me } from "./session";
import {
  announceDiscarded,
  beginSignIn,
  endLocalSession,
  installSessionListener,
  loadMe,
  openWorkspace,
  rejectMessage,
  sessionChangedElsewhere,
  signOut,
  startSession,
  type RuntimeDeps,
} from "./workspace-runtime";

const meOf = (id: string): Me => ({
  user: { id, name: `User ${id}`, email: `${id}@example.test`, image: null },
  workspaces: [{ id: "w1", name: "Acme", slug: "acme" }],
});
const W1 = meOf("x").workspaces[0]!;
const handlers = { onSignedOut: () => undefined, onRemoved: () => undefined };

/** The cache a previous page load of `userId` left behind. */
const cacheUser = (userId: string) => localStorage.setItem(CACHE_KEY, JSON.stringify({ v: 1, me: meOf(userId) }));

/** A local database of `userId`'s copy of w1, with one unsent transaction, closed again. */
async function localCopy(userId: string): Promise<void> {
  const p = await openPersistence({ userId, workspaceId: "w1" });
  await p.putOutbox({
    id: `0190f000-0000-7000-8000-00000000000${userId.length}`,
    projectId: "p1",
    ops: [{ kind: "issue.update", issueId: "i1", patch: { title: "unsent" } }],
  });
  await p.close();
}

const filigreeDatabases = async () =>
  (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith("filigree:"));

/** Lets pending promise chains and IndexedDB requests run. */
const flush = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

/** `fetch` answering `/api/me` with `meAnswer` (a body, a status, or a promise) and `/api/auth/sign-out` with 200. */
function stubFetch(meAnswer: Me | number | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/me") {
      if (meAnswer instanceof Promise) return meAnswer;
      return typeof meAnswer === "number"
        ? new Response(null, { status: meAnswer })
        : new Response(JSON.stringify(meAnswer), { status: 200 });
    }
    if (url === "/api/auth/sign-out") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/**
 * The sync client's network, recorded: every socket it opens and every snapshot request it makes. The
 * snapshot never answers unless `snapshot` is given (most tests only ask whether the client started);
 * with it, every snapshot request gets that page (or that HTTP status).
 */
function network(opts: { snapshot?: object | number } = {}) {
  const sockets: { url: string; sent: string[]; ws: WebSocketLike }[] = [];
  const snapshotRequests: string[] = [];
  const deps: RuntimeDeps = {
    socketFactory: (url) => {
      const sent: string[] = [];
      const ws: WebSocketLike = {
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: (data) => void sent.push(data),
        close: () => undefined,
      };
      sockets.push({ url, sent, ws });
      return ws;
    },
    fetch: (input) => {
      snapshotRequests.push(String(input));
      if (opts.snapshot === undefined) return new Promise<Response>(() => undefined);
      if (typeof opts.snapshot === "number") return Promise.resolve(new Response(null, { status: opts.snapshot }));
      return Promise.resolve(new Response(JSON.stringify(opts.snapshot), { status: 200 }));
    },
  };
  return { sockets, snapshotRequests, deps };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await endLocalSession();
  localStorage.clear();
});

describe("session and local data", () => {
  it("signing out deletes every local database and the cached user", async () => {
    setMe(meOf("x"));
    await localCopy("x");
    await localCopy("y");
    expect(localStorage.getItem(CACHE_KEY)).not.toBeNull();
    const fetchMock = stubFetch(meOf("x"));

    await signOut();

    expect(fetchMock).toHaveBeenCalledWith("/api/auth/sign-out", { method: "POST" });
    expect(await filigreeDatabases()).toEqual([]);
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
    expect(me()).toBeNull();
  });

  it("the same user keeps the local databases, and a 401 deletes them", async () => {
    setMe(meOf("x"));
    await localCopy("x");
    stubFetch(meOf("x"));
    await loadMe(true);
    expect(await filigreeDatabases()).toEqual([databaseName("x", "w1")]);
    expect(meConfirmed()).toBe(true);

    stubFetch(401);
    await loadMe(true);
    expect(await filigreeDatabases()).toEqual([]);
    expect(me()).toBeNull();
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it("sync does not start while /api/me is pending or failing", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    expect(me()).toEqual(meOf("x"));
    expect(meConfirmed()).toBe(false);
    let answer: (r: Response) => void = () => undefined;
    stubFetch(new Promise<Response>((resolve) => (answer = resolve)));
    const net = network();

    // The cached user's store opens and renders, with its unsent transaction...
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, net.deps);
    expect(runtime.store.pendingTransactions()).toHaveLength(1);
    const asking = loadMe();
    await flush();
    // ...but nothing syncs while the server has not answered,
    expect(net.snapshotRequests).toEqual([]);
    expect(net.sockets).toEqual([]);
    // (`connecting` from the start: the footer never says "Offline" before the first connection.)
    expect(runtime.client.status).toBe("connecting");

    // nor when it fails (here a 503, which is retried later).
    answer(new Response(null, { status: 503 }));
    await asking;
    await flush();
    expect(meConfirmed()).toBe(false);
    expect(net.snapshotRequests).toEqual([]);
    expect(net.sockets).toEqual([]);
    expect(me()).toEqual(meOf("x"));

    // The server confirms the same user: sync starts (no cursor, so with the snapshot).
    stubFetch(meOf("x"));
    await loadMe(true);
    await flush();
    expect(net.snapshotRequests).toEqual(["/api/w/w1/snapshot"]);
    expect(runtime.client.status).toBe("syncing");
  });

  it("waiting on /api/me with no network reads offline, and connecting again once an answer comes", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    const down = Promise.reject(new TypeError("Failed to fetch"));
    down.catch(() => undefined);
    stubFetch(down);
    const net = network();
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, net.deps);
    await loadMe();
    await flush();
    // No answer at all: "Offline" (with the unsent-changes count), not "Connecting" forever.
    expect(runtime.client.status).toBe("offline");
    expect(net.sockets).toEqual([]);
    // The server answers (a 503 is an answer): back to connecting, still waiting.
    stubFetch(503);
    await loadMe(true);
    await flush();
    expect(runtime.client.status).toBe("connecting");
    // It confirms the user: sync starts.
    stubFetch(meOf("x"));
    await loadMe(true);
    await flush();
    expect(runtime.client.status).toBe("syncing");
  });

  it("the browser going offline before the first connection reads offline; back online, connecting", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    stubFetch(new Promise<Response>(() => undefined));
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, network().deps);
    expect(runtime.client.status).toBe("connecting");
    window.dispatchEvent(new Event("offline"));
    expect(runtime.client.status).toBe("offline");
    window.dispatchEvent(new Event("online"));
    expect(runtime.client.status).toBe("connecting");
  });

  it("the server naming another user wipes and never sends the old outbox", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    const net = network();
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, net.deps);
    stubFetch(meOf("y"));

    await loadMe(true);
    await flush();

    expect(net.snapshotRequests).toEqual([]);
    expect(net.sockets).toEqual([]);
    expect(runtime.client.status).toBe("offline");
    expect(await filigreeDatabases()).toEqual([]);
    expect(me()).toEqual(meOf("y"));
    expect(JSON.parse(localStorage.getItem(CACHE_KEY)!).me.user.id).toBe("y");
  });

  it("a failed request keeps the cached user, unconfirmed, and asks again later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      cacheUser("x");
      restoreSession();
      await localCopy("x");
      const fetchMock = vi.fn(async () => {
        throw new TypeError("network down");
      });
      vi.stubGlobal("fetch", fetchMock);

      await loadMe(true);
      expect(me()).toEqual(meOf("x"));
      expect(meConfirmed()).toBe(false);
      expect(await filigreeDatabases()).toEqual([databaseName("x", "w1")]);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed /api/me is asked again as soon as the browser is back online (B-M1)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      cacheUser("x");
      restoreSession();
      let online = false;
      const fetchMock = vi.fn(async () => {
        if (!online) throw new TypeError("network down");
        return new Response(JSON.stringify(meOf("x")), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      await loadMe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(meConfirmed()).toBe(false);
      // Back online long before the next retry (1 s): asked at once, not when the backoff fires.
      online = true;
      window.dispatchEvent(new Event("online"));
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(meConfirmed()).toBe(true);
      // Confirmed: the backoff and the listener are gone.
      await vi.advanceTimersByTimeAsync(60_000);
      window.dispatchEvent(new Event("online"));
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the sign-in marker drops the cache before it is read, and the local databases", async () => {
    cacheUser("x");
    await localCopy("x");
    window.history.replaceState(null, "", "/?signed-in=1&keep=1");
    try {
      await startSession();
      expect(me()).toBeUndefined();
      expect(localStorage.getItem(CACHE_KEY)).toBeNull();
      expect(window.location.search).toBe("?keep=1");
      expect(await filigreeDatabases()).toEqual([]);
    } finally {
      window.history.replaceState(null, "", "/");
    }

    // Without the marker, a page load restores the cached user.
    cacheUser("x");
    await startSession();
    expect(me()).toEqual(meOf("x"));
    expect(meConfirmed()).toBe(false);
  });

  it("opening the sign-in page deletes the cached user and every local database", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    // Even when the server still knows X (so loadMe alone would keep the data), the page wipes.
    let answer: (r: Response) => void = () => undefined;
    stubFetch(new Promise<Response>((resolve) => (answer = resolve)));

    const opening = beginSignIn();
    await flush();
    expect(await filigreeDatabases()).toEqual([]);
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
    expect(me()).toBeNull();

    answer(new Response(JSON.stringify(meOf("x")), { status: 200 }));
    await opening;
    expect(me()).toEqual(meOf("x"));
    expect(meConfirmed()).toBe(true);
  });

  it("another tab removing or replacing the cached user stops this tab's sync", async () => {
    setMe(meOf("x"));
    const net = network();
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, net.deps);
    await flush();
    expect(runtime.client.status).toBe("syncing");
    const ended = vi.fn();
    const uninstall = installSessionListener(ended);
    try {
      // The same user rewritten (a refreshed workspace list): nothing happens.
      window.dispatchEvent(new StorageEvent("storage", { key: CACHE_KEY, newValue: JSON.stringify({ v: 1, me: meOf("x") }) }));
      // Another key: nothing happens.
      window.dispatchEvent(new StorageEvent("storage", { key: "unrelated", newValue: null }));
      await flush();
      expect(ended).not.toHaveBeenCalled();
      expect(runtime.client.status).toBe("syncing");

      // The other tab signed out.
      window.dispatchEvent(new StorageEvent("storage", { key: CACHE_KEY, newValue: null }));
      await flush();
      expect(ended).toHaveBeenCalledTimes(1);
      expect(runtime.client.status).toBe("offline");
      expect(me()).toBeNull();
      // This tab leaves the cache to the other tab.
      expect(localStorage.getItem(CACHE_KEY)).not.toBeNull();

      // Another user signed in elsewhere while this tab was X's.
      setMe(meOf("x"));
      const second = await openWorkspace(W1, meOf("x").user, handlers, network().deps);
      await flush();
      window.dispatchEvent(new StorageEvent("storage", { key: CACHE_KEY, newValue: JSON.stringify({ v: 1, me: meOf("y") }) }));
      await flush();
      expect(ended).toHaveBeenCalledTimes(2);
      expect(second.client.status).toBe("offline");
    } finally {
      uninstall();
    }
  });
});

describe("unsent changes at session end (B-M2)", () => {
  it("are counted before the wipe and announced once after the next sign-in", async () => {
    cacheUser("x");
    restoreSession();
    await localCopy("x");
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, network().deps);
    expect(runtime.store.pendingTransactions()).toHaveLength(1);
    stubFetch(meOf("x"));
    vi.mocked(toast).mockClear();

    await signOut();
    expect(await filigreeDatabases()).toEqual([]);
    // Nothing is said until the user signs in again.
    announceDiscarded();
    expect(toast).not.toHaveBeenCalled();

    window.history.replaceState(null, "", "/?signed-in=1");
    try {
      await startSession();
    } finally {
      window.history.replaceState(null, "", "/");
    }
    announceDiscarded();
    expect(toast).toHaveBeenCalledOnce();
    expect(vi.mocked(toast).mock.calls[0]![0]).toBe("1 unsent change was discarded");
    announceDiscarded();
    expect(toast).toHaveBeenCalledOnce();
  });

  it("nothing is announced when no change was pending", async () => {
    setMe(meOf("x"));
    stubFetch(meOf("x"));
    vi.mocked(toast).mockClear();
    await signOut();
    window.history.replaceState(null, "", "/?signed-in=1");
    try {
      await startSession();
    } finally {
      window.history.replaceState(null, "", "/");
    }
    announceDiscarded();
    expect(toast).not.toHaveBeenCalled();
  });
});

describe("rejectMessage", () => {
  it("says plainly that an internal failure lost the change", () => {
    expect(rejectMessage("internal", "internal error")).toBe("Something went wrong saving that change");
  });
});

describe("a stale /api/me answer", () => {
  it("an answer to a request made before this tab's session ended is dropped", async () => {
    setMe(meOf("x"));
    let answer: (r: Response) => void = () => undefined;
    stubFetch(new Promise<Response>((resolve) => (answer = resolve)));
    const asking = loadMe(true);
    await flush();

    await endLocalSession();
    answer(new Response(JSON.stringify(meOf("x")), { status: 200 }));
    await asking;
    await flush();

    expect(me()).toBeNull();
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });

  it("an answer to a request made before another tab ended the session is dropped", async () => {
    setMe(meOf("x"));
    let answer: (r: Response) => void = () => undefined;
    stubFetch(new Promise<Response>((resolve) => (answer = resolve)));
    const asking = loadMe(true);
    await flush();

    // The other tab signed out: it removed the cache, and this tab hears of it.
    localStorage.removeItem(CACHE_KEY);
    expect(sessionChangedElsewhere(new StorageEvent("storage", { key: CACHE_KEY, newValue: null }))).toBe(true);
    answer(new Response(JSON.stringify(meOf("x")), { status: 200 }));
    await asking;
    await flush();

    expect(me()).toBeNull();
    expect(meConfirmed()).toBe(false);
    expect(localStorage.getItem(CACHE_KEY)).toBeNull();
  });
});

describe("a sync socket refused before it opened", () => {
  const page = { object: "w1", syncId: 0, entities: [], nextCursor: null };

  /** Opens w1 for x with sync running, then has its socket close before it opened, as a refused upgrade does. */
  async function refusedUpgrade(meFetch: () => Promise<Response>) {
    setMe(meOf("x"));
    const onSignedOut = vi.fn();
    const onRemoved = vi.fn();
    const net = network({ snapshot: page });
    await openWorkspace(W1, meOf("x").user, { onSignedOut, onRemoved }, net.deps);
    await flush();
    expect(net.sockets).toHaveLength(1);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/me") return meFetch();
      throw new Error(`unexpected fetch ${String(input)}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    net.sockets[0]!.ws.onclose?.(new CloseEvent("close", { code: 1006 }));
    await flush();
    return { net, onSignedOut, onRemoved, fetchMock };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("/api/me 401 signs out, and no further socket opens", async () => {
    const { net, onSignedOut, onRemoved, fetchMock } = await refusedUpgrade(async () => new Response(null, { status: 401 }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(onSignedOut).toHaveBeenCalledOnce();
    expect(onRemoved).not.toHaveBeenCalled();
    expect(net.sockets).toHaveLength(1);
  });

  it("a signed-in answer without the workspace leaves it", async () => {
    const removed = { ...meOf("x"), workspaces: [] };
    const { net, onSignedOut, onRemoved } = await refusedUpgrade(async () => new Response(JSON.stringify(removed), { status: 200 }));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRemoved).toHaveBeenCalledExactlyOnceWith(W1);
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(net.sockets).toHaveLength(1);
  });

  it("a network error keeps the backoff going", async () => {
    const { net, onSignedOut, onRemoved, fetchMock } = await refusedUpgrade(async () => {
      throw new TypeError("network down");
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    expect(net.sockets).toHaveLength(2);
    expect(onSignedOut).not.toHaveBeenCalled();
    expect(onRemoved).not.toHaveBeenCalled();
  });
});

describe("a cold load", () => {
  it("a cold load into the Inbox never shows offline before the first connect", async () => {
    // A returning user opens /inbox on a fresh page (the network up; earlier tests left it unreachable): the
    // cached user's store opens while /api/me is still in flight.
    setServerUnreachable(false);
    cacheUser("x");
    restoreSession();
    let answer: (r: Response) => void = () => undefined;
    stubFetch(new Promise<Response>((resolve) => (answer = resolve)));
    const sockets: WebSocketLike[] = [];
    const deps: RuntimeDeps = {
      socketFactory: () => {
        const ws: WebSocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null, send: () => undefined, close: () => undefined };
        sockets.push(ws);
        return ws;
      },
      fetch: (input) => {
        const path = String(input);
        const body = path.endsWith("/notifications") ? { items: [], nextCursor: null, unread: 0 } : { object: "w1", syncId: 3, entities: [], nextCursor: null };
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      },
    };
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, deps);
    // Every status the footer and the Inbox could show (the Inbox's offline sentence needs `offline`).
    const seen: string[] = [];
    const stop = reaction(() => runtime.client.status, (s) => seen.push(s), { fireImmediately: true });
    try {
      const asking = loadMe();
      await flush();
      answer(new Response(JSON.stringify(meOf("x")), { status: 200 }));
      await asking;
      await flush();
      expect(sockets).toHaveLength(1);
      sockets[0]!.onopen?.(new Event("open"));
      for (const m of [{ t: "visibility", projectIds: [] }, { t: "caught-up", syncId: 3 }]) {
        sockets[0]!.onmessage?.(new MessageEvent("message", { data: JSON.stringify(m) }));
      }
      await flush();
      expect(runtime.client.status).toBe("live");
      expect(seen).not.toContain("offline");
      expect(seen[0]).toBe("connecting");
    } finally {
      stop();
    }
  });
});

describe("a server on a newer protocol", () => {
  it("stops sync and shows a toast that stays until the user reloads", async () => {
    setMe(meOf("x"));
    const net = network({ snapshot: 426 });
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, net.deps);
    await flush();

    expect(runtime.client.status).toBe("offline");
    expect(net.snapshotRequests).toHaveLength(1);
    expect(toast).toHaveBeenCalledWith(
      "Filigree was updated. Reload to continue.",
      expect.objectContaining({ duration: Infinity, dismissible: false, action: expect.objectContaining({ label: "Reload" }) }),
    );
  });
});

describe("notifications", () => {
  it("the first page is asked for each time sync goes live, and on no other occasion", async () => {
    setMe(meOf("x"));
    const requests: string[] = [];
    const sockets: WebSocketLike[] = [];
    const snapshot = { object: "w1", syncId: 3, entities: [], nextCursor: null };
    const deps: RuntimeDeps = {
      socketFactory: () => {
        const ws: WebSocketLike = { onopen: null, onmessage: null, onclose: null, onerror: null, send: () => undefined, close: () => undefined };
        sockets.push(ws);
        return ws;
      },
      fetch: (input) => {
        const path = String(input);
        requests.push(path);
        const body = path.endsWith("/notifications") ? { items: [], nextCursor: null, unread: 2 } : snapshot;
        return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
      },
    };
    const runtime = await openWorkspace(W1, meOf("x").user, handlers, deps);
    await flush();
    const live = async (ws: WebSocketLike) => {
      ws.onopen?.(new Event("open"));
      for (const m of [{ t: "visibility", projectIds: [] }, { t: "caught-up", syncId: 3 }]) {
        ws.onmessage?.(new MessageEvent("message", { data: JSON.stringify(m) }));
      }
      await flush();
    };
    expect(requests).toEqual(["/api/w/w1/snapshot"]);
    await live(sockets[0]!);
    expect(runtime.client.status).toBe("live");
    expect(requests).toEqual(["/api/w/w1/snapshot", "/api/w/w1/notifications"]);
    expect(runtime.store.unreadCount).toBe(2);
    expect(runtime.client.notificationsState).toBe("done");

    // A dropped socket and a reconnect: asked for again once live.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      sockets[0]!.onclose?.(new CloseEvent("close", { code: 1006 }));
      await vi.advanceTimersByTimeAsync(BACKOFF_MAX_MS);
    } finally {
      vi.useRealTimers();
    }
    expect(sockets).toHaveLength(2);
    await live(sockets[1]!);
    expect(requests.filter((r) => r.endsWith("/notifications"))).toHaveLength(2);
  });
});
