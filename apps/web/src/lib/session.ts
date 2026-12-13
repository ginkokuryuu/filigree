// The signed-in user and their workspaces (`GET /api/me`), fetched once per page load and kept in an
// observable box, so the workspace routes render without a request on navigation.
import { observable, runInAction } from "mobx";

export interface SessionUser {
  id: string;
  name: string | null;
  email: string;
  image: string | null;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
}

export interface Me {
  user: SessionUser;
  workspaces: WorkspaceSummary[];
}

/** `undefined`: not loaded yet. `null`: signed out. `"error"`: the request failed (shown with a retry). */
export type MeState = Me | null | undefined | "error";

const state = observable.box<MeState>(undefined, { deep: false });
let inflight: Promise<void> | null = null;

/** Observable. */
export function me(): MeState {
  return state.get();
}

/** Fetches `/api/me` unless it is loaded or loading; `force` fetches again. */
export function loadMe(force = false): Promise<void> {
  if (!force && (inflight !== null || state.get() !== undefined)) return inflight ?? Promise.resolve();
  const request = (async () => {
    let next: MeState;
    try {
      const res = await fetch("/api/me");
      if (res.status === 401) next = null;
      else if (!res.ok) next = "error";
      else next = (await res.json()) as Me;
    } catch {
      next = "error";
    }
    runInAction(() => state.set(next));
  })();
  inflight = request;
  void request.finally(() => {
    if (inflight === request) inflight = null;
  });
  return request;
}

/** The session ended (sign-out, or the server said 401): forget the user. */
export function clearMe(): void {
  runInAction(() => state.set(null));
}

/** Ends the session on the server. The caller closes the workspace and goes to sign-in. */
export async function signOut(): Promise<void> {
  // A same-origin fetch sends `Origin`, which requireSameOrigin checks on every POST.
  await fetch("/api/auth/sign-out", { method: "POST" }).catch(() => undefined);
  clearMe();
}

/** Display name: the user's name, else their email. */
export function displayName(user: SessionUser): string {
  return user.name ?? user.email;
}
