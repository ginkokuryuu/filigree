import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Node 26 has its own `localStorage` global (undefined without --localstorage-file, with a warning
// when read), which hides jsdom's. Put jsdom's in its place before session.ts reads it, without
// touching Node's getter.
vi.hoisted(() => {
  const { window } = (globalThis as unknown as { jsdom: { window: Window } }).jsdom;
  Object.defineProperty(globalThis, "localStorage", { value: window.localStorage, configurable: true, writable: true });
});

import { databaseName, deleteLocalDatabases, openPersistence } from "@/store/persist";
import { me, meConfirmed, setMe, type Me } from "./session";
import { loadMe, signOut } from "./workspace-runtime";

const CACHE_KEY = "filigree:session";
const meOf = (id: string): Me => ({
  user: { id, name: `User ${id}`, email: `${id}@example.test`, image: null },
  workspaces: [{ id: "w1", name: "Acme", slug: "acme" }],
});

/** A local database of `userId`'s copy of w1, with one unsent transaction, closed again. */
async function localCopy(userId: string): Promise<void> {
  const p = await openPersistence({ userId, workspaceId: "w1" });
  await p.putOutbox({
    id: `0190f000-0000-7000-8000-00000000000${userId.length}`,
    projectId: "p1",
    ops: [{ kind: "issue.update", issueId: "i1", patch: { title: "unsent" } }],
  });
  p.close();
}

const filigreeDatabases = async () =>
  (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith("filigree:"));

/** `fetch` answering `/api/me` with `meAnswer` (a body, or a status) and `/api/auth/sign-out` with 200. */
function stubFetch(meAnswer: Me | number) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/me") {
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

beforeEach(() => {
  localStorage.clear();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await deleteLocalDatabases();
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

  it("the server naming another user than the cached one deletes the local databases first", async () => {
    setMe(meOf("x"));
    await localCopy("x");
    stubFetch(meOf("y"));

    await loadMe(true);

    expect(await filigreeDatabases()).toEqual([]);
    expect(me()).toEqual(meOf("y"));
    expect(JSON.parse(localStorage.getItem(CACHE_KEY)!).me.user.id).toBe("y");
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

  it("a failed request keeps the cached user (a reload renders from the local store)", async () => {
    setMe(meOf("x"));
    await localCopy("x");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("network down");
      }),
    );

    await loadMe(true);

    expect(me()).toEqual(meOf("x"));
    expect(await filigreeDatabases()).toEqual([databaseName("x", "w1")]);
  });
});
