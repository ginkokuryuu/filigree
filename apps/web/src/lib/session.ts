// The signed-in user and their workspaces (`GET /api/me`), in an observable box. The last answer is
// kept in localStorage, so a reload opens the user's local store and renders it before `/api/me`
// returns (instant UI). It is only a hint: the local databases are named by user, so opening the
// cached user's store can show only that user's own rows, and `loadMe` (workspace-runtime.tsx) wipes
// every local database when the server answers with another user or with 401.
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
const CACHE_KEY = "filigree:session";
const CACHE_VERSION = 1;

const isString = (v: unknown): v is string => typeof v === "string";
const isNullableString = (v: unknown): v is string | null => v === null || typeof v === "string";

/** The cached answer, or undefined when there is none or it is not the expected shape. */
function readCache(): Me | undefined {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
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

function writeCache(value: Me | null): void {
  try {
    if (value === null) localStorage.removeItem(CACHE_KEY);
    else localStorage.setItem(CACHE_KEY, JSON.stringify({ v: CACHE_VERSION, me: value }));
  } catch {
    // Storage refused (private mode, quota): the next reload waits for `/api/me`.
  }
}

const state = observable.box<MeState>(readCache(), { deep: false });
/** Whether the server has answered on this page load (the state may come from the cache until then). */
const confirmed = observable.box(false);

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

/** Display name: the user's name, else their email. */
export function displayName(user: SessionUser): string {
  return user.name ?? user.email;
}
