// Route marks (Task 1.9): every invocation names its route in one log line (`markRoute`), for the CPU gate to
// join on. The gate (scripts/check-cpu-budget.ts, Task 2.10) reads them back from Workers Logs, where each mark is
// a log line with its invocation's `requestId`.
//
// Labels: a Worker request is `<method> <matched Hono route pattern>` (app.ts). A workspace object
// invocation is labelled by the object: `object GET /api/w/:workspaceId/snapshot` and `…/sync` for the two
// requests the Worker forwards, `ws <message type>` for a socket message (with the transaction id for
// `ws tx`), `rpc <method>` (with the transaction id for `rpc submit`), `ws close` and `alarm`: every entry
// point of the object marks, with the same labels the event info would give. The quota object's marks start
// with `quota`.
//
// Cold or warm: every mark says whether its invocation was the first its isolate handled ("cold": startup,
// first-time compilation and the like, which put 8 to 24 ms on 1 to 2 ms routes on staging) or a later one
// ("warm"). The Worker's fetch path (app.ts) and each object class keep their own `IsolateStart` at module
// scope, since an object runs in its own isolate.
//
// First call of a route (controller ruling 2026-12-15, Task 2.10 follow-up): the first call of each route pattern
// in an isolate pays V8's first-run compilation of that route's code, even when the isolate is warm, and after
// every deploy each route has such calls on several fresh isolates. That call's mark carries `"first": true`
// (a module-scope set of the route patterns seen); every later call of the route in the isolate has no `first`.
// The gate leaves first calls out of its per-route 7 ms rule only (scripts/cpu-gate.ts).
//
// Marks are written only where the var `TRACE_ROUTES` is "1", which only `env.staging` sets, so a self-hosted
// deploy writes no extra log line per invocation.

/** The log line's prefix; the rest of the line is the mark as JSON. */
export const ROUTE_MARK_PREFIX = "filigree.route ";

/** Whether an invocation was the first its isolate handled. */
export type Start = "cold" | "warm";

/**
 * `start` is absent from marks written before the flag existed; those count as warm. `first` is present (true) only
 * on the first call of the route in its isolate; absent on every other call, and on marks written before it existed.
 */
export type RouteMark = { route: string; txId?: string; start?: Start; first?: true };

/** The binding that switches route marks on. */
export type TraceEnv = { TRACE_ROUTES?: string };

/** Longest transaction id kept (`txId` has no protocol maximum). */
const TX_ID_MAX = 64;

/**
 * The route patterns this isolate has marked (module state lives as long as the isolate). Patterns are a small fixed
 * set; past `SEEN_ROUTES_MAX` no new route is flagged first, which only keeps more calls under the 7 ms rule.
 */
const seenRoutes = new Set<string>();
const SEEN_ROUTES_MAX = 500;

/** Whether this is the first call of `route` in the isolate (and records it). */
function firstCall(route: string): boolean {
  if (seenRoutes.has(route) || seenRoutes.size >= SEEN_ROUTES_MAX) return false;
  seenRoutes.add(route);
  return true;
}

/**
 * Tells an isolate's first invocation from the rest. Keep one at module scope per isolate kind (module state
 * lives as long as the isolate) and call `next()` once per invocation: "cold" the first time, "warm" after.
 */
export class IsolateStart {
  #first = true;

  next(): Start {
    if (!this.#first) return "warm";
    this.#first = false;
    return "cold";
  }
}

/**
 * Writes this invocation's route mark when `env.TRACE_ROUTES` is "1". Call once per invocation, with
 * `start` from the isolate's `IsolateStart`. The first call of `route` in the isolate gets `first: true`.
 */
export function markRoute(env: TraceEnv, route: string, start: Start, txId?: string): void {
  if (env.TRACE_ROUTES !== "1") return;
  const mark: RouteMark = txId === undefined ? { route, start } : { route, txId: txId.slice(0, TX_ID_MAX), start };
  if (firstCall(route)) mark.first = true;
  console.log(ROUTE_MARK_PREFIX + JSON.stringify(mark));
}
