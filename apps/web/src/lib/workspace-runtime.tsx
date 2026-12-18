// One open workspace: its local store (loaded from IndexedDB) and its sync client. Routes under
// `/w/:slug` read everything from the store; nothing here waits for the network before rendering
// (`SyncClient.start()` is never awaited: it does not resolve while first-load pages are retried).
// The store may open from the cached user before `/api/me` answers (instant UI), but the sync client
// starts only once the server has confirmed that same user, so nothing cached is synced or resent
// under another session.
//
// Also the session's lifecycle: `startSession`, `loadMe`, `beginSignIn`, `signOut`,
// `endLocalSession` and the cross-tab listener, which close the open workspace and delete every
// local database so the next user of the browser finds none of them.
import { workspaceObjectName, type ObjectName, type RejectCode } from "@filigree/sync";
import { autorun, reaction, when } from "mobx";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { DisplaySettings } from "./display";
import { deleteLocalDatabases, openPersistence, type Persistence, type UnsavedWrites } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { SyncClient, type AccessCheck, type SyncClientOptions } from "@/sync/sync-client";
import {
  addDiscarded,
  CACHE_KEY,
  currentUserId,
  fetchMe,
  forgetMe,
  me,
  meConfirmed,
  parseCache,
  restoreSession,
  serverUnreachable,
  setMe,
  takeDiscarded,
  type SessionUser,
  type WorkspaceSummary,
} from "./session";

export interface WorkspaceRuntime {
  workspace: WorkspaceSummary;
  user: SessionUser;
  store: WorkspaceStore;
  client: SyncClient;
  /** Each list or board page's display settings (Task 2.5), read when the workspace opened. */
  display: DisplaySettings;
  /** Local writes that failed and are not made good yet (Task 2.9), for the sync status. Observable. */
  unsaved: UnsavedWrites;
}

export interface RuntimeHandlers {
  /** The session ended (close code 4401 or HTTP 401). */
  onSignedOut: () => void;
  /** The user is no longer a member of the workspace (4403 or HTTP 403). */
  onRemoved: (workspace: WorkspaceSummary) => void;
}

/** What the sync client talks to; tests replace them. */
export interface RuntimeDeps {
  socketFactory?: SyncClientOptions["socketFactory"];
  fetch?: typeof fetch;
}

/** What a permanent reject tells the user; the change has already been rolled back. */
export function rejectMessage(code: RejectCode, message: string): string {
  switch (code) {
    case "forbidden":
      return "You don't have permission to change this issue";
    case "not_found":
      return "That issue no longer exists, so the change was undone";
    case "conflict":
      return "Your change conflicted with another one and was undone";
    case "internal":
      return "Something went wrong saving that change";
    default:
      return `The change was undone: ${message}`;
  }
}

interface Open {
  runtime: WorkspaceRuntime;
  persistence: Persistence;
  /** Cancels the wait for the server to confirm the user. */
  cancelSync: () => void;
}

// One workspace is open at a time. It outlives the components that use it (a remount, or React's
// double effects in development, must not restart sync); opening another workspace closes it.
let current: { key: string; opening: Promise<Open> } | null = null;

/** A deletion of the local databases that every open waits for (sign-out and a fresh sign-in start one). */
let pendingWipe: Promise<void> = Promise.resolve();

function reportWipeError(e: unknown): void {
  console.error("filigree: could not delete the local databases", e);
}

function wipeLocalDatabases(): Promise<void> {
  pendingWipe = deleteLocalDatabases().catch(reportWipeError);
  return pendingWipe;
}

/** Unsent changes the previous session end discarded, to announce after this sign-in (`announceDiscarded`). */
let discardedAtSignIn = 0;

/**
 * Restores the session for this page load (`restoreSession`) and, after a fresh sign-in, deletes
 * every local database before any workspace opens. Call once, before the router reads the location.
 */
export function startSession(): Promise<void> {
  const { freshSignIn } = restoreSession();
  if (!freshSignIn) return pendingWipe;
  discardedAtSignIn += takeDiscarded();
  return wipeLocalDatabases();
}

/**
 * After a fresh sign-in, tells the user how many unsent changes the previous session's end discarded
 * (B-M2), once. The app root calls it when it mounts, after the toaster.
 */
export function announceDiscarded(): void {
  const n = discardedAtSignIn;
  discardedAtSignIn = 0;
  if (n > 0) toast(n === 1 ? "1 unsent change was discarded" : `${n} unsent changes were discarded`);
}

/**
 * The server runs a newer protocol and sync has stopped: a toast that stays until the user reloads.
 * Unsent edits are kept in the outbox and resent after the reload.
 */
function showUpdateRequired(): void {
  toast("Filigree was updated. Reload to continue.", {
    id: "update-required",
    duration: Infinity,
    dismissible: false,
    action: { label: "Reload", onClick: () => window.location.reload() },
  });
}

/**
 * The sync client's access check after a refused upgrade (`GET /api/me`): 401, or another user now signed
 * in on this browser, is `signed-out`; signed in without the workspace is `removed`; a failed request or
 * any other status is `unknown`, so the client keeps its backoff. Changes no session state: the
 * `onSignedOut` and `onRemoved` handlers do that.
 */
async function checkAccess(userId: string, workspaceId: string): Promise<AccessCheck> {
  const answer = await fetchMe();
  if (answer === "error") return "unknown";
  if (answer === null || answer.user.id !== userId) return "signed-out";
  return answer.workspaces.some((w) => w.id === workspaceId) ? "member" : "removed";
}

async function open(
  workspace: WorkspaceSummary,
  user: SessionUser,
  handlers: RuntimeHandlers,
  deps: RuntimeDeps,
): Promise<Open> {
  await pendingWipe;
  const persistence = await openPersistence({ userId: user.id, workspaceId: workspace.id });
  const store = new WorkspaceStore(persistence, { userId: user.id });
  await store.load();
  const display = new DisplaySettings(persistence, await persistence.loadDisplays().catch(() => new Map<string, unknown>()));
  const projectClients = new Map<ObjectName, SyncClient>();
  let syncStarted = false;
  const makeClient = (object: ObjectName, isWorkspace: boolean): SyncClient =>
    new SyncClient({
      workspaceId: workspace.id,
      object,
      store,
      userId: user.id,
      onReject: (code, message) => toast.error(rejectMessage(code, message)),
      onSignedOut: handlers.onSignedOut,
      onRemoved: () => handlers.onRemoved(workspace),
      checkAccess: () => checkAccess(user.id, workspace.id),
      onUpdateRequired: showUpdateRequired,
      ...(isWorkspace
        ? {
            onRouteTx: (tx, frame) => {
              if (tx.projectId === null) return;
              const host = store.projects.get(tx.projectId)?.host;
              if (host) projectClients.get(host)?.sendIfLive(tx, frame);
            },
          }
        : {}),
      ...(deps.socketFactory ? { socketFactory: deps.socketFactory } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
    });
  const client = makeClient(workspaceObjectName(workspace.id), true);
  // Task 4.3: one SyncClient per dedicated ProjectObject host (`project.host !== null`).
  const stopProjectClients = autorun(() => {
    const wanted = new Set<ObjectName>();
    for (const p of store.projects.values()) {
      if (p.host !== null && p.host !== undefined) wanted.add(p.host);
    }
    for (const [host, sub] of projectClients) {
      if (!wanted.has(host)) {
        sub.stop();
        projectClients.delete(host);
      }
    }
    for (const host of wanted) {
      if (!projectClients.has(host)) {
        const sub = makeClient(host, false);
        projectClients.set(host, sub);
        if (syncStarted) void sub.start();
      }
    }
  });
  // The user may come from the cache: no snapshot, socket, send or outbox resend until the server
  // confirms this same user. Another user, or a 401, closes this workspace before that can happen.
  const cancelStart = when(
    () => meConfirmed() && currentUserId() === user.id,
    () => {
      syncStarted = true;
      void client.start();
      for (const sub of projectClients.values()) void sub.start();
    },
  );
  // While it waits: "Offline" when the browser is offline or `/api/me` got no answer, "Connecting" otherwise,
  // so opening Filigree without a network says so (and shows the unsent-changes count).
  const stopWaitingStatus = autorun(() => client.setWaitingStatus(serverUnreachable()));
  // The first page of notifications each time sync goes live (Task 2.4): at start, and after a reconnect,
  // so a tab catches up on pushes its socket missed. Never on a navigation; new rows come in the push.
  const stopNotifications = reaction(
    () => client.status === "live",
    (live) => {
      if (live) void client.loadNotifications();
    },
  );
  const cancelSync = () => {
    cancelStart();
    stopProjectClients();
    stopWaitingStatus();
    stopNotifications();
    for (const sub of projectClients.values()) sub.stop();
    projectClients.clear();
  };
  return { runtime: { workspace, user, store, client, display, unsaved: persistence.unsaved }, persistence, cancelSync };
}

/** The open runtime for this workspace and user, opening it (and closing any other) if needed. */
export function openWorkspace(
  workspace: WorkspaceSummary,
  user: SessionUser,
  handlers: RuntimeHandlers,
  deps: RuntimeDeps = {},
): Promise<WorkspaceRuntime> {
  const key = `${user.id}\u0000${workspace.id}`;
  if (current?.key !== key) {
    void closeWorkspace();
    current = { key, opening: open(workspace, user, handlers, deps) };
  }
  return current.opening.then((o) => o.runtime);
}

/** Stops sync and closes the database of the open workspace, if any. */
export async function closeWorkspace(): Promise<void> {
  const closing = current;
  current = null;
  if (closing === null) return;
  try {
    const { runtime, persistence, cancelSync } = await closing.opening;
    cancelSync();
    runtime.client.stop();
    await persistence.close();
  } catch {
    // It never opened.
  }
}

// --- session ---

/**
 * Bumped whenever this tab's session ends (`endLocalSession`, `sessionChangedElsewhere`). A `/api/me`
 * answer to a request made under an older value is dropped: it describes a session that is over, and
 * acting on it could re-cache the previous user, whose next sign-in would then wipe the new user's
 * database, outbox included.
 */
let sessionGeneration = 0;

/** Unsent transactions in the open workspace's store; 0 when none is open. */
async function pendingInOpenWorkspace(): Promise<number> {
  const open = current;
  if (open === null) return 0;
  try {
    return (await open.opening).runtime.store.pendingTransactions().length;
  } catch {
    return 0; // it never opened
  }
}

/**
 * The session is over on this browser (signed out, or the server said 401 or named another user):
 * counts the open workspace's unsent changes for the next sign-in to announce, closes it, deletes every
 * local database (rows and outbox) and forgets the cached user.
 */
export async function endLocalSession(): Promise<void> {
  sessionGeneration++;
  stopMeRetry();
  addDiscarded(await pendingInOpenWorkspace());
  await closeWorkspace();
  await wipeLocalDatabases();
  setMe(null);
}

/** Work held back on this page that must reach the server before the session ends (`flushAtSignOut`). */
const signOutFlushes = new Set<() => void>();

/**
 * Registers `flush`, run first by `signOut` while the socket is still open: an Undo window's pending change
 * is sent instead of being lost with the session. Returns its unregistration.
 */
export function flushAtSignOut(flush: () => void): () => void {
  signOutFlushes.add(flush);
  return () => void signOutFlushes.delete(flush);
}

/**
 * Sends what `flushAtSignOut` holds, signs out on the server, then ends the session locally (whether or not
 * the server answered).
 */
export async function signOut(): Promise<void> {
  for (const flush of [...signOutFlushes]) {
    try {
      flush();
    } catch (e) {
      console.error("filigree: a change held for Undo could not be sent at sign-out", e);
    }
  }
  // A same-origin fetch sends `Origin`, which requireSameOrigin checks on every POST.
  const res = await fetch("/api/auth/sign-out", { method: "POST" }).catch(() => null);
  if (res === null || !res.ok) toast.error("Filigree couldn't reach the server, so you may still be signed in there");
  await endLocalSession();
}

/** Set when another tab ended this tab's session: that tab has already deleted the local data. */
let signInWipeDone = false;

/**
 * The sign-in page opened: deletes the cached user and every local database (unless another tab
 * just did), then asks the server, which may say the visitor is signed in after all.
 */
export async function beginSignIn(): Promise<void> {
  if (signInWipeDone) signInWipeDone = false;
  else await endLocalSession();
  await loadMe(true);
}

/**
 * Handles a `storage` event from another tab. When it removed the cached user or replaced it with
 * another user, this tab's session is over: its sync client stops, its store is dropped and it
 * forgets the user, leaving the cache alone (it now belongs to the other tab). True when the caller
 * should go to sign-in.
 */
export function sessionChangedElsewhere(event: StorageEvent): boolean {
  if (event.key !== null && event.key !== CACHE_KEY) return false;
  const mine = currentUserId();
  if (mine === undefined) return false;
  const next = event.key === null ? undefined : parseCache(event.newValue);
  if (next?.user.id === mine) return false;
  sessionGeneration++;
  stopMeRetry();
  void closeWorkspace();
  forgetMe();
  signInWipeDone = true;
  return true;
}

/** Listens for another tab ending or switching the session; `onEnded` goes to sign-in. */
export function installSessionListener(onEnded: () => void): () => void {
  const listener = (event: StorageEvent) => {
    if (sessionChangedElsewhere(event)) onEnded();
  };
  window.addEventListener("storage", listener);
  return () => window.removeEventListener("storage", listener);
}

let inflight: Promise<void> | null = null;

/** Retries of a failed `/api/me`: 1 s, doubling to 30 s. */
export const ME_RETRY_MIN_MS = 1000;
export const ME_RETRY_MAX_MS = 30_000;
let meRetryAttempt = 0;
let meRetryTimer: ReturnType<typeof setTimeout> | null = null;

function scheduleMeRetry(): void {
  if (meRetryTimer !== null) return;
  const delay = Math.min(ME_RETRY_MAX_MS, ME_RETRY_MIN_MS * 2 ** meRetryAttempt++);
  meRetryTimer = setTimeout(() => {
    meRetryTimer = null;
    void loadMe(true);
  }, delay);
  // Back online: ask at once instead of waiting out the backoff (up to 30 s; B-M1).
  globalThis.addEventListener?.("online", retryMeNow);
}

/** The browser came back online while a retry waits: the retry runs now. */
function retryMeNow(): void {
  if (meRetryTimer === null) return;
  clearTimeout(meRetryTimer);
  meRetryTimer = null;
  void loadMe(true);
}

function stopMeRetry(): void {
  if (meRetryTimer !== null) clearTimeout(meRetryTimer);
  meRetryTimer = null;
  meRetryAttempt = 0;
  globalThis.removeEventListener?.("online", retryMeNow);
}

/**
 * Asks the server who is signed in (`GET /api/me`) unless it already answered on this page load or
 * is being asked; `force` asks again. Until it answers, the cached user (if any) still renders from
 * the local store, but nothing syncs (see `open`). A 401, or another user than the cached one, ends
 * the local session first (every local database is deleted). A failed request (network, or any
 * other status) keeps the cached user unconfirmed and is retried on a backoff. An answer that arrives
 * after this tab's session ended is dropped (`sessionGeneration`).
 */
export function loadMe(force = false): Promise<void> {
  if (inflight !== null) return force ? inflight.then(() => loadMe(true)) : inflight;
  if (!force && meConfirmed()) return Promise.resolve();
  const request = (async () => {
    const generation = sessionGeneration;
    const next = await fetchMe();
    if (generation !== sessionGeneration) return;
    if (next === "error") {
      if (me() === undefined) setMe("error");
      scheduleMeRetry();
      return;
    }
    stopMeRetry();
    const known = currentUserId();
    if (next === null) await endLocalSession();
    else if (known !== undefined && known !== next.user.id) await endLocalSession();
    setMe(next);
  })();
  inflight = request;
  void request.finally(() => {
    if (inflight === request) inflight = null;
  });
  return request;
}

const RuntimeContext = createContext<WorkspaceRuntime | null>(null);

export function WorkspaceRuntimeProvider({ runtime, children }: { runtime: WorkspaceRuntime; children: ReactNode }) {
  return <RuntimeContext.Provider value={runtime}>{children}</RuntimeContext.Provider>;
}

/** The open workspace. Only inside `/w/:slug`. */
export function useWorkspace(): WorkspaceRuntime {
  const runtime = useContext(RuntimeContext);
  if (runtime === null) throw new Error("useWorkspace outside a workspace route");
  return runtime;
}

/**
 * Opens the workspace and returns its runtime once the local store is loaded (an IndexedDB read),
 * or the error that stopped it. `null` while opening.
 */
export function useOpenWorkspace(
  workspace: WorkspaceSummary | undefined,
  user: SessionUser | undefined,
  handlers: RuntimeHandlers,
): { runtime: WorkspaceRuntime | null; error: unknown } {
  const [result, setResult] = useState<{ key: string; runtime: WorkspaceRuntime | null; error: unknown } | null>(null);
  const key = workspace && user ? `${user.id}\u0000${workspace.id}` : null;
  useEffect(() => {
    if (!workspace || !user || key === null) return;
    let live = true;
    openWorkspace(workspace, user, handlers).then(
      (runtime) => live && setResult({ key, runtime, error: null }),
      (error: unknown) => {
        console.error("filigree: could not open the workspace", error);
        if (live) setResult({ key, runtime: null, error });
      },
    );
    return () => {
      live = false;
    };
    // Keyed by user and workspace only: the handlers are read once, when the workspace opens.
  }, [key]);
  if (result === null || result.key !== key) return { runtime: null, error: null };
  return { runtime: result.runtime, error: result.error };
}
