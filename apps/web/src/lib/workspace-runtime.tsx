// One open workspace: its local store (loaded from IndexedDB) and its sync client. Routes under
// `/w/:slug` read everything from the store; nothing here waits for the network before rendering
// (`SyncClient.start()` is never awaited: it does not resolve while first-load pages are retried).
// Also the session's lifecycle: `loadMe`, `signOut` and `endLocalSession`, which close the open
// workspace and delete every local database so the next user of the browser finds none of them.
import { workspaceObjectName, type RejectCode } from "@filigree/sync";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { deleteLocalDatabases, openPersistence, type Persistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { SyncClient } from "@/sync/sync-client";
import { currentUserId, fetchMe, me, meConfirmed, setMe, type SessionUser, type WorkspaceSummary } from "./session";

export interface WorkspaceRuntime {
  workspace: WorkspaceSummary;
  user: SessionUser;
  store: WorkspaceStore;
  client: SyncClient;
}

export interface RuntimeHandlers {
  /** The session ended (close code 4401 or HTTP 401). */
  onSignedOut: () => void;
  /** The user is no longer a member of the workspace (4403 or HTTP 403). */
  onRemoved: (workspace: WorkspaceSummary) => void;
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
    default:
      return `The change was undone: ${message}`;
  }
}

interface Open {
  runtime: WorkspaceRuntime;
  persistence: Persistence;
}

// One workspace is open at a time. It outlives the components that use it (a remount, or React's
// double effects in development, must not restart sync); opening another workspace closes it.
let current: { key: string; opening: Promise<Open> } | null = null;

async function open(workspace: WorkspaceSummary, user: SessionUser, handlers: RuntimeHandlers): Promise<Open> {
  const persistence = await openPersistence({ userId: user.id, workspaceId: workspace.id });
  const store = new WorkspaceStore(persistence, { userId: user.id });
  await store.load();
  const client = new SyncClient({
    workspaceId: workspace.id,
    object: workspaceObjectName(workspace.id),
    store,
    onReject: (code, message) => toast.error(rejectMessage(code, message)),
    onSignedOut: handlers.onSignedOut,
    onRemoved: () => handlers.onRemoved(workspace),
  });
  void client.start();
  return { runtime: { workspace, user, store, client }, persistence };
}

/** The open runtime for this workspace and user, opening it (and closing any other) if needed. */
export function openWorkspace(
  workspace: WorkspaceSummary,
  user: SessionUser,
  handlers: RuntimeHandlers,
): Promise<WorkspaceRuntime> {
  const key = `${user.id}\u0000${workspace.id}`;
  if (current?.key !== key) {
    void closeWorkspace();
    current = { key, opening: open(workspace, user, handlers) };
  }
  return current.opening.then((o) => o.runtime);
}

/** Stops sync and closes the database of the open workspace, if any. */
export async function closeWorkspace(): Promise<void> {
  const closing = current;
  current = null;
  if (closing === null) return;
  try {
    const { runtime, persistence } = await closing.opening;
    runtime.client.stop();
    persistence.close();
  } catch {
    // It never opened.
  }
}

// --- session ---

/**
 * The session is over on this browser (signed out, or the server said 401): closes the open
 * workspace, deletes every local database (rows and outbox) and forgets the cached user.
 */
export async function endLocalSession(): Promise<void> {
  await closeWorkspace();
  try {
    await deleteLocalDatabases();
  } catch (e) {
    console.error("filigree: could not delete the local databases", e);
  }
  setMe(null);
}

/** Signs out on the server, then ends the session locally (whether or not the server answered). */
export async function signOut(): Promise<void> {
  // A same-origin fetch sends `Origin`, which requireSameOrigin checks on every POST.
  const res = await fetch("/api/auth/sign-out", { method: "POST" }).catch(() => null);
  if (res === null || !res.ok) toast.error("Filigree couldn't reach the server, so you may still be signed in there");
  await endLocalSession();
}

let inflight: Promise<void> | null = null;

/**
 * Asks the server who is signed in (`GET /api/me`) unless it already answered on this page load or
 * is being asked; `force` asks again. Until it answers, the cached user (if any) stands, so a reload
 * renders from the local store at once. A 401, or another user than the cached one, ends the local
 * session first (every local database is deleted). A failed request keeps the cached user.
 */
export function loadMe(force = false): Promise<void> {
  if (inflight !== null) return force ? inflight.then(() => loadMe(true)) : inflight;
  if (!force && meConfirmed()) return Promise.resolve();
  const request = (async () => {
    const next = await fetchMe();
    if (next === "error") {
      if (me() === undefined) setMe("error");
      return;
    }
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
