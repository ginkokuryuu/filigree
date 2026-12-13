// The signed-in user and their workspaces (`GET /api/me`), in an observable box. The last answer is
// kept in localStorage, so a reload can render the user's local store before `/api/me` returns
// (instant UI). The cache is only a hint, never trusted for sync: the sync client starts only once
// the server confirms the same user (workspace-runtime.tsx), and a 401 or another user wipes every
// local database first. A fresh sign-in (`?signed-in=1` from the OAuth callback) drops the cache
// before it is read.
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

/** `undefined`: not known yet. `null`: signed out. `"error"`: the request failed and nothing is cached. */
export type MeState = Me | null | undefined | "error";

/** The localStorage key of the cached `/api/me` answer (same origin only; removed on sign-out). */
export const CACHE_KEY = "filigree:session";

/** The query parameter the OAuth callback adds to its redirect after a successful sign-in. */
export const SIGNED_IN_MARKER = "signed-in";
const CACHE_VERSION = 1;

const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";

/** A cached answer as stored under `CACHE_KEY`, or undefined when absent or not the expected shape. */
export function parseCache(raw: string | null): Me | undefined {
  try {
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as { v?: unknown; me?: Partial<Me> };
    const m = parsed.me;
    const u = m?.user;
    if (parsed.v !== CACHE_VERSION || !u || !isString(u.id) || !isString(u.email)) return undefined;
    if (!isNullableString(u.name) || !isNullableString(u.image) || !Array.isArray(m.workspaces)) return undefined;
    if (!m.workspaces.every((w) => isString(w?.id) && isString(w?.name) && isString(w?.slug))) return undefined;
    return { user: u, workspaces: m.workspaces };
  } catch {
    return undefined;
  }
}

function readCache(): Me | undefined {
  try {
    return parseCache(localStorage.getItem(CACHE_KEY));
  } catch {
    return undefined;
  }
}

function writeCache(value: Me | null): void {
  try {
    if (value === null) localStorage.removeItem(CACHE_KEY);
    else localStorage.setItem(CACHE_KEY, JSON.stringify({ v: CACHE_VERSION, me: value }));
  } catch {
    // Storage refused (private mode, quota): the next reload waits for `/api/me`.
  }
}

const state = observable.box<MeState>(undefined, { deep: false });
/** Whether the server has answered on this page load (the state may come from the cache until then). */
const confirmed = observable.box(false);

/**
 * Restores the session as a page load does: the cached user, unconfirmed. When the URL carries the
 * sign-in marker, the cache is removed before anything reads it and the marker is taken out of the
 * URL; `freshSignIn` tells the caller to delete the local databases too. Call before the router
 * reads the location.
 */
export function restoreSession(): { freshSignIn: boolean } {
  const url = new URL(window.location.href);
  const freshSignIn = url.searchParams.has(SIGNED_IN_MARKER);
  if (freshSignIn) {
    writeCache(null);
    url.searchParams.delete(SIGNED_IN_MARKER);
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
  }
  const cached = freshSignIn ? undefined : readCache();
  runInAction(() => {
    state.set(cached);
    confirmed.set(false);
  });
  return { freshSignIn };
}

/** Observable. */
export function me(): MeState {
  return state.get();
}

/** Observable: true once `/api/me` has answered on this page load. */
export function meConfirmed(): boolean {
  return confirmed.get();
}

/** The user the state names, if any. */
export function currentUserId(): string | undefined {
  const s = state.get();
  return typeof s === "object" && s !== null ? s.user.id : undefined;
}

/** Forgets the user in this tab only (another tab changed the cache, which is left as it is). */
export function forgetMe(): void {
  runInAction(() => {
    state.set(null);
    confirmed.set(false);
  });
}

/** Sets the state; a server answer (`Me` or null) also updates the cache and marks it confirmed. */
export function setMe(next: Me | null | "error"): void {
  if (next !== "error") writeCache(next);
  runInAction(() => {
    state.set(next);
    if (next !== "error") confirmed.set(true);
  });
}

/** `GET /api/me`: the answer, null on 401, `"error"` when the request failed. */
export async function fetchMe(): Promise<Me | null | "error"> {
  try {
    const res = await fetch("/api/me");
    if (res.status === 401) return null;
    if (!res.ok) return "error";
    return (await res.json()) as Me;
  } catch {
    return "error";
  }
}

/**
 * Unsent changes a session end deleted with the local databases (B-M2): counted before the wipe and
 * kept in localStorage (the wipe and the sign-in redirect lie between), then taken once after the next
 * sign-in to tell the user.
 */
export const DISCARDED_KEY = "filigree:discarded";

/** Adds `n` to the discarded count. */
export function addDiscarded(n: number): void {
  if (n <= 0) return;
  try {
    localStorage.setItem(DISCARDED_KEY, String(takeDiscarded() + n));
  } catch {
    // Storage refused: the count is lost, the wipe goes on.
  }
}

/** The discarded count, removed as it is read; 0 when there is none. */
export function takeDiscarded(): number {
  try {
    const n = Number(localStorage.getItem(DISCARDED_KEY));
    localStorage.removeItem(DISCARDED_KEY);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Display name: the user's name, else their email. */
export function displayName(user: SessionUser): string {
  return user.name ?? user.email;
}
