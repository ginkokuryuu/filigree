// Reading Workers Logs through the account's SQL API (`POST /accounts/{id}/analytics/sql`, a text/plain body,
// dataset `logs.workersLogs`), shared by the CI CPU gate (check-cpu-budget.ts, Task 2.10) and the weekly CPU watch
// (cpu-weekly.ts). The token needs Workers Observability Read (and Account Analytics Read for the SQL API).
//
// What the dataset holds (measured on staging, 2026-12-15): one `cf-worker-event` row per invocation, with
// `attributes['$workers.cpuTimeMs']` (CPU, floored to whole ms), `['$workers.wallTimeMs']`, `['$workers.outcome']`
// (`ok`, `canceled`, `responseStreamDisconnected`, … and `exceededCpu` when Cloudflare stopped the call),
// `['$workers.executionModel']` (`stateless` for the Worker, `durableObject` for an object), `['$workers.eventType']`
// (`fetch`, `jsrpc`, `hibernatableWebSocket`, …), the request's path and method for a fetch, the entrypoint (object
// class) and RPC method for an object call; and one `cf-worker` row per `console.log` line, with the same
// `requestId` as its invocation (the route marks, apps/worker/src/route-mark.ts). Ids in paths come back as
// `REDACTED`. Timestamps are UTC with ms.
//
// Sampling: the dataset is declared adaptively sampled (`MIN` and `MAX` are refused: "not supported on sampled
// datasets"), and every row carries `sampleInterval`. With `observability.head_sampling_rate` left at its default
// (1), every row on staging had `sampleInterval` 1: 97,674 rows over the 7 days to 2026-12-15, and the route marks
// of one CI load matched load-staging.ts's exact counts (110 `GET /api/me`, 110 + 2 sign-outs). So aggregates are
// done here, over the rows, never with the API's MAX; the gate fails closed on any row with `sampleInterval` ≠ 1.

/** The most rows one query returns here; a range with more is split (`fetchRange`). */
export const MAX_ROWS = 10_000;

/** Runs one SQL statement and returns its rows. Throws on an HTTP error or a body without `data`. */
export type SqlClient = (sql: string) => Promise<Record<string, unknown>[]>;

export type Credentials = { token: string; account: string; apiBase: string };

/**
 * `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from the environment (`CLOUDFLARE_API_BASE_URL` overrides the
 * API base, as for wrangler), or null when either is missing. The values are never printed.
 */
export function credentialsFromEnv(env: NodeJS.ProcessEnv): Credentials | null {
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) return null;
  return { token, account, apiBase: env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4" };
}

/** A SQL API client. `fetchImpl` is for tests. An error message holds the status and the body, never the token. */
export function sqlClient(credentials: Credentials, fetchImpl: typeof fetch = fetch): SqlClient {
  return async (sql) => {
    const res = await fetchImpl(`${credentials.apiBase}/accounts/${credentials.account}/analytics/sql`, {
      method: "POST",
      headers: { authorization: `Bearer ${credentials.token}`, "content-type": "text/plain" },
      body: sql,
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`SQL API: HTTP ${res.status}: ${text.slice(0, 500)}`);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new Error(`SQL API: not JSON: ${text.slice(0, 200)}`);
    }
    const data = (body as { data?: unknown }).data;
    if (!Array.isArray(data)) throw new Error(`SQL API: no data in ${text.slice(0, 200)}`);
    return data as Record<string, unknown>[];
  };
}

/** A Worker script name the statements may hold: letters, digits, `_` and `-` only (nothing typed reaches SQL as is). */
export const isScriptName = (name: string): boolean => /^[\w-]+$/.test(name);

/** A SQL timestamp literal, rebuilt by `toISOString()` from a number (never from typed text). */
export const sqlTime = (ms: number): string => `'${new Date(ms).toISOString()}'`;

/**
 * Every row of `[sinceMs, untilMs)`: `statement(since, until)` builds the SELECT for a range (its time bounds as
 * `sqlTime` literals, ending in `LIMIT ${MAX_ROWS}`). A range that returns `MAX_ROWS` rows may have more, so it is
 * split in two and each half read again, down to one second; a second with that many rows throws.
 */
export async function fetchRange(
  client: SqlClient,
  statement: (since: string, until: string) => string,
  sinceMs: number,
  untilMs: number,
): Promise<Record<string, unknown>[]> {
  const rows = await client(statement(sqlTime(sinceMs), sqlTime(untilMs)));
  if (rows.length < MAX_ROWS) return rows;
  if (untilMs - sinceMs <= 1_000) {
    throw new Error(`${MAX_ROWS} or more rows from ${new Date(sinceMs).toISOString()} to ${new Date(untilMs).toISOString()}: too many to read`);
  }
  const middle = sinceMs + Math.floor((untilMs - sinceMs) / 2);
  return [...(await fetchRange(client, statement, sinceMs, middle)), ...(await fetchRange(client, statement, middle, untilMs))];
}

/** The `cf-worker-event` row's columns both scripts read. */
export const EVENT_COLUMNS = [
  "timestamp",
  "requestId",
  "sampleInterval",
  "attributes['$workers.cpuTimeMs'] AS cpuMs",
  "attributes['$workers.wallTimeMs'] AS wallMs",
  "attributes['$workers.executionModel'] AS model",
  "attributes['$workers.eventType'] AS eventType",
  "attributes['$workers.outcome'] AS outcome",
  "attributes['$workers.event.path'] AS path",
  "attributes['$workers.event.request.method'] AS method",
  "attributes['$workers.entrypoint'] AS entrypoint",
  "attributes['$workers.event.rpcMethods.0'] AS rpcMethod",
].join(", ");

/** A number from a row, NaN when the column is missing or empty (`Number(null)` would be 0: fail closed instead). */
export function num(value: unknown): number {
  if (value === null || value === undefined || value === "") return NaN;
  return Number(value);
}

/** A string column, `""` when missing. */
export const str = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

/** Where an invocation ran. */
export type Source = "worker" | "object";

/** One invocation, from its `cf-worker-event` row. */
export type LogEvent = {
  requestId: string;
  /** The row's `timestamp` as the API returns it (UTC, ms). */
  at: string;
  source: Source;
  eventType: string;
  /** `$workers.outcome`; `""` when the row had none (both scripts fail closed on it: `hasOutcome`). */
  outcome: string;
  /** Floored ms; NaN when the row had none. */
  cpuMs: number;
  wallMs: number;
  /** NaN when the row had none. */
  sampleInterval: number;
  /** The label from the event alone (`routeFromEvent`). */
  label: string;
};

/** A row selected with `EVENT_COLUMNS`. */
export function eventFromRow(row: Record<string, unknown>): LogEvent {
  const source: Source = str(row.model) === "durableObject" ? "object" : "worker";
  const eventType = str(row.eventType) || "unknown";
  return {
    requestId: str(row.requestId),
    at: str(row.timestamp),
    source,
    eventType,
    outcome: str(row.outcome),
    cpuMs: num(row.cpuMs),
    wallMs: num(row.wallMs),
    sampleInterval: num(row.sampleInterval),
    label: routeFromEvent({ source, eventType, method: str(row.method), path: str(row.path), entrypoint: str(row.entrypoint), rpcMethod: str(row.rpcMethod) }),
  };
}

/** Matches one path segment that is an id: a redacted one, a UUID, a long hex or digit run, or a long token. */
const ID_SEGMENT = /^(REDACTED|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{16,}|\d+|(?=[\w-]*\d)[\w-]{20,})$/i;

/**
 * A request path as a route pattern: the query string dropped, and every id segment (`REDACTED`, as Workers Logs
 * writes most of them, a UUID, a long hex or digit run, or a 20+ character token with a digit) as `:id`.
 */
export function normalisePath(path: string): string {
  const bare = path.split("?")[0]!.split("#")[0]!;
  if (bare === "") return "/";
  return bare
    .split("/")
    .map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment))
    .join("/");
}

/**
 * A route label from the event alone (no route mark): `<method> <path pattern>` for a Worker fetch, prefixed
 * `object ` for an object's; `<Class> rpc <method>` for an object RPC; `<Class> <event type>` otherwise.
 */
export function routeFromEvent(e: { source: Source; eventType: string; method: string; path: string; entrypoint: string; rpcMethod: string }): string {
  if (e.eventType === "fetch" && e.path !== "") {
    return `${e.source === "object" ? "object " : ""}${e.method || "?"} ${normalisePath(e.path)}`;
  }
  const owner = e.entrypoint || e.source;
  if (e.eventType === "jsrpc") return `${owner} rpc ${e.rpcMethod || "?"}`;
  return `${owner} ${e.eventType}`;
}

/** Whether a row had an outcome: without one the `exceeded*` tripwire cannot see the invocation, so it fails closed. */
export const hasOutcome = (outcome: string): boolean => outcome !== "";

/** A CPU value the rules can use: a finite number, not negative. */
export const readableCpu = (cpuMs: number): boolean => Number.isFinite(cpuMs) && cpuMs >= 0;

/** An outcome that says Cloudflare stopped the invocation at a limit (`exceededCpu`, and `exceededMemory` and the like). */
export const isLimitOutcome = (outcome: string): boolean => outcome.startsWith("exceeded");

/** Nearest-rank percentile of `values` (any order). `values` must not be empty. */
export function percentile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!;
}

/** The largest of `values`, null when empty (no spread: a 7-day list can be long). */
export function maxOf(values: readonly number[]): number | null {
  let max: number | null = null;
  for (const v of values) if (max === null || v > max) max = v;
  return max;
}
