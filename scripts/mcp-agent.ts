// The scripted MCP agent of the staging load (Task 3.10, scripts/load-staging.ts): an OAuth client that registers
// once, is approved with the owner's dev session for scopes `read` and `write` only (never `delete`), and keeps its
// registration and tokens in a JSON cache that CI stores encrypted between runs (.github/workflows/ci.yml).
//
// KV on the Free plan allows 1,000 writes a day, so the agent spends at most `AGENT_KV_WRITES_PER_DAY` (10) per UTC day,
// counted in the cache itself: a registration 1 (once per `REGISTRATION_MAX_AGE_DAYS`), a (re)authorization 3 (the
// grant 1, the code exchange 2; plus 1 KV list) when there is no usable grant, then refreshes at 2 each while the day's
// total stays within 10 (4 refreshes on an ordinary day, 3 on an authorization day). A token that is not needed is not
// refreshed. Nothing here prints a token.

export const AGENT_KV_WRITES_PER_DAY = 10;
/** KV writes per operation (Task 3.9, measured with a counting binding). */
export const KV_WRITES = { register: 1, authorize: 3, refresh: 2 } as const;
/** A registration is redone after this long (the cache may outlive a client the deployment dropped). */
export const REGISTRATION_MAX_AGE_DAYS = 90;
/** An access token this close to its expiry is refreshed before use. */
export const ACCESS_MARGIN_MS = 5 * 60_000;
export const AGENT_CLIENT_NAME = "Filigree CI agent";
export const AGENT_REDIRECT = "http://127.0.0.1:53682/callback";

export type AgentCache = {
  clientId: string | null;
  /** The workspace the grant was approved for: another one needs a new authorization. */
  workspaceId: string | null;
  registeredAt: number | null;
  accessToken: string | null;
  accessExpiresAt: number;
  refreshToken: string | null;
  refreshExpiresAt: number;
  /** The UTC day `kvWrites` counts. */
  day: string;
  kvWrites: number;
};

export const emptyCache = (): AgentCache => ({
  clientId: null,
  workspaceId: null,
  registeredAt: null,
  accessToken: null,
  accessExpiresAt: 0,
  refreshToken: null,
  refreshExpiresAt: 0,
  day: "",
  kvWrites: 0,
});

const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);

/** A cache read from JSON: every field checked, anything else treated as empty (a corrupt cache costs a re-auth). */
export function parseCache(json: string | null): AgentCache {
  if (json === null || json.trim() === "") return emptyCache();
  let raw: Partial<Record<keyof AgentCache, unknown>>;
  try {
    raw = JSON.parse(json) as typeof raw;
  } catch {
    return emptyCache();
  }
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length < 4_096 ? v : null);
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
  return {
    clientId: str(raw.clientId),
    workspaceId: str(raw.workspaceId),
    registeredAt: typeof raw.registeredAt === "number" ? raw.registeredAt : null,
    accessToken: str(raw.accessToken),
    accessExpiresAt: num(raw.accessExpiresAt),
    refreshToken: str(raw.refreshToken),
    refreshExpiresAt: num(raw.refreshExpiresAt),
    day: typeof raw.day === "string" ? raw.day : "",
    kvWrites: num(raw.kvWrites),
  };
}

/**
 * The KV writes counted against today: those spent, plus 1 kept for a registration unless one was made today (a
 * registration comes first in the day's budget, so 4 refreshes fit on an ordinary day and 3 after an authorization).
 */
export function spentToday(cache: AgentCache, now: number): number {
  const spent = cache.day === utcDay(now) ? cache.kvWrites : 0;
  const registeredToday = cache.registeredAt !== null && utcDay(cache.registeredAt) === utcDay(now);
  return registeredToday ? spent : spent + KV_WRITES.register;
}

/** Records `kind`'s writes against today. */
export function spend(cache: AgentCache, now: number, kind: keyof typeof KV_WRITES): void {
  cache.kvWrites = (cache.day === utcDay(now) ? cache.kvWrites : 0) + KV_WRITES[kind];
  cache.day = utcDay(now);
  if (kind === "register") cache.registeredAt = now;
}

export const needsRegistration = (c: AgentCache, now: number): boolean =>
  c.clientId === null || c.registeredAt === null || now - c.registeredAt > REGISTRATION_MAX_AGE_DAYS * 86_400_000;
export const accessUsable = (c: AgentCache, now: number): boolean => c.accessToken !== null && c.accessExpiresAt - ACCESS_MARGIN_MS > now;
export const refreshUsable = (c: AgentCache, now: number): boolean => c.refreshToken !== null && c.refreshExpiresAt > now;

/**
 * What a run does with its cache, before any request: `register` and `authorize` when the cache has no usable
 * client or grant (or the grant is for another workspace), `refresh` when the access token is (nearly) expired, or `skip` when today's writes cannot pay for
 * what is needed (the access token is expired and the budget is spent). Each step spends from the budget when taken.
 */
export function planAgent(cache: AgentCache, now: number, workspaceId: string): { steps: ("register" | "authorize" | "refresh")[] } | { skip: string } {
  const steps: ("register" | "authorize" | "refresh")[] = [];
  const register = needsRegistration(cache, now);
  // A registration today pays its own write instead of the one `spentToday` keeps for it.
  let writes = register ? (cache.day === utcDay(now) ? cache.kvWrites : 0) : spentToday(cache, now);
  const need = (kind: keyof typeof KV_WRITES) => {
    writes += KV_WRITES[kind];
    steps.push(kind);
  };
  if (register) {
    need("register");
    need("authorize");
  } else if (cache.workspaceId !== workspaceId) {
    need("authorize");
  } else if (!accessUsable(cache, now)) {
    if (refreshUsable(cache, now)) need("refresh");
    else need("authorize");
  }
  if (steps.length > 0 && writes > AGENT_KV_WRITES_PER_DAY) {
    return { skip: `today's ${AGENT_KV_WRITES_PER_DAY} KV writes are spent (${cache.day === utcDay(now) ? cache.kvWrites : 0} spent so far) and the cached access token has expired` };
  }
  return { steps };
}

// ---- the protocol ----

const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

type Tokens = { access_token: string; refresh_token: string; expires_in?: number; scope?: string };

/** Stores a token answer in the cache (access 1 hour, refresh 30 days unless the answer says otherwise). */
export function storeTokens(cache: AgentCache, t: Tokens, now: number): void {
  cache.accessToken = t.access_token;
  cache.accessExpiresAt = now + (t.expires_in ?? 3600) * 1000;
  cache.refreshToken = t.refresh_token;
  cache.refreshExpiresAt = now + 30 * 86_400_000;
}

/** One `/mcp` JSON-RPC request's answer, read from JSON or from the last event of an SSE stream. */
export async function readRpc(res: Response): Promise<{ result?: Record<string, unknown>; error?: { code: number; message: string } }> {
  const text = await res.text();
  if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const data = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim());
    return JSON.parse(data[data.length - 1] ?? "{}") as Awaited<ReturnType<typeof readRpc>>;
  }
  return JSON.parse(text) as Awaited<ReturnType<typeof readRpc>>;
}

/** A `tools/call` answer: whether it is a tool error, and its text. */
export function toolText(answer: Awaited<ReturnType<typeof readRpc>>): { isError: boolean; text: string } {
  if (answer.error !== undefined) return { isError: true, text: `JSON-RPC ${answer.error.code}: ${answer.error.message}` };
  const r = answer.result as { content?: { text?: string }[]; isError?: boolean } | undefined;
  return { isError: r?.isError === true, text: (r?.content ?? []).map((c) => c.text ?? "").join("") };
}

export const mcpHeaders = (accessToken: string): Record<string, string> => ({
  authorization: `Bearer ${accessToken}`,
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  "mcp-protocol-version": "2025-06-18",
});
