// The contract between the Worker and its Tail Worker (Task 1.9). Every invocation names its route in one
// log line (`markRoute`); the Tail Worker (tail/index.ts) turns each trace item into Analytics Engine
// points (`dataPoints`), which scripts/check-cpu-budget.ts reads back.
//
// Labels: a Worker request is `<method> <matched Hono route pattern>` (app.ts). A workspace object
// invocation is labelled by the object: `object GET /api/w/:workspaceId/snapshot` and `…/sync` for the two
// requests the Worker forwards, `ws <message type>` for a socket message (with the transaction id for
// `ws tx`), `rpc <method>` (with the transaction id for `rpc submit`), `ws close` and `alarm`: every entry
// point of the object marks, with the same labels the event info would give. Anything without a mark (the
// Worker's queue handler) is labelled from the trace item's event info, so no invocation goes unlabelled.
//
// Cold or warm: every mark says whether its invocation was the first its isolate handled ("cold": startup,
// first-time compilation and the like, which put 8 to 24 ms on 1 to 2 ms routes on staging) or a later one
// ("warm"). The Worker's fetch path (app.ts) and the workspace object class (object.ts) each keep their own
// `IsolateStart` at module scope, since the object runs in its own isolate. The tail stores the flag as blob4
// on every point; a mark without it (a deploy from before the flag) counts as warm.
//
// Marks are written only where the var `TRACE_ROUTES` is "1", which only `env.staging` sets (the only
// tailed deployment), so a self-hosted deploy writes no extra log line per invocation.

/** The log line's prefix; the rest of the line is the mark as JSON. */
export const ROUTE_MARK_PREFIX = "filigree.route ";

/** Whether an invocation was the first its isolate handled. */
export type Start = "cold" | "warm";

/** `start` is absent from marks written before the flag existed; those count as warm. */
export type RouteMark = { route: string; txId?: string; start?: Start };

/** The binding that switches route marks on. */
export type TraceEnv = { TRACE_ROUTES?: string };

/** Longest route label and transaction id kept (`txId` has no protocol maximum; a blob has a size limit). */
const ROUTE_MAX = 128;
const TX_ID_MAX = 64;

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
 * `start` from the isolate's `IsolateStart`.
 */
export function markRoute(env: TraceEnv, route: string, start: Start, txId?: string): void {
  if (env.TRACE_ROUTES !== "1") return;
  const mark: RouteMark = txId === undefined ? { route, start } : { route, txId: txId.slice(0, TX_ID_MAX), start };
  console.log(ROUTE_MARK_PREFIX + JSON.stringify(mark));
}

/** The Free plan's CPU limit per invocation, in ms. An invocation above it gets an extra over-budget point. */
export const CPU_LIMIT_MS = 10;
/** The index of the over-budget points, kept apart so Analytics Engine's sampling leaves them alone. */
export const OVER_BUDGET_INDEX = "over-budget";
/** The design line per invocation, in ms (decision 0002: page sizes give p99 ≤ 7). */
export const P99_LINE_MS = 7;
/**
 * The index of the over-line points (`cpuTime > P99_LINE_MS`). Rare by design, so sampling leaves them
 * alone; the check counts them per route instead of reading a percentile off sampled points.
 */
export const OVER_LINE_INDEX = "over-line";

/** The fields of a trace item the tail reads (a subset of `TraceItem`, so tests can build one). */
export type TraceInput = Pick<TraceItem, "event" | "eventTimestamp" | "logs" | "scriptName" | "outcome" | "cpuTime" | "wallTime">;

/** The first route mark in the item's logs, or null. */
function findMark(logs: readonly TraceLog[]): RouteMark | null {
  for (const log of logs) {
    const first: unknown = Array.isArray(log.message) ? log.message[0] : log.message;
    if (typeof first !== "string" || !first.startsWith(ROUTE_MARK_PREFIX)) continue;
    try {
      const mark = JSON.parse(first.slice(ROUTE_MARK_PREFIX.length)) as Partial<RouteMark>;
      if (typeof mark.route !== "string") continue;
      const route = mark.route.slice(0, ROUTE_MAX);
      const start: Start = mark.start === "cold" ? "cold" : "warm";
      return typeof mark.txId === "string" ? { route, txId: mark.txId.slice(0, TX_ID_MAX), start } : { route, start };
    } catch {
      continue;
    }
  }
  return null;
}

/** A label from the event info alone, for invocations that write no mark. Never contains ids. */
function eventLabel(event: TraceItem["event"]): string {
  if (event === null) return "unknown";
  if ("request" in event) return `${event.request.method} (unmarked)`;
  if ("rpcMethod" in event) return `rpc ${event.rpcMethod}`;
  if ("getWebSocketEvent" in event) return `ws ${event.getWebSocketEvent.webSocketEventType}`;
  if ("cron" in event) return "scheduled";
  if ("queue" in event) return "queue";
  if ("scheduledTime" in event) return "alarm";
  return "other";
}

/**
 * The Analytics Engine points for one trace item: always one point
 * (`blobs: [route, outcome, txId ?? "", start]`, `doubles: [cpuTime, wallTime, eventTimestamp]`,
 * `indexes: [scriptName]`), plus the same point under `indexes: ["over-line"]` when
 * `cpuTime > P99_LINE_MS`, plus under `indexes: ["over-budget"]` when `cpuTime > CPU_LIMIT_MS` (an invocation
 * over 10 ms writes all three). `eventTimestamp` (ms) lets the check exclude warm-ups by invocation time
 * rather than by the time the point was written; an item without one gets `now` (the tail's own time,
 * shortly after the invocation), so it still falls inside the check's window. `start` (blob4) is the mark's
 * "cold" or "warm"; a mark without it, or no mark, is "warm".
 */
export function dataPoints(item: TraceInput, now: number = Date.now()): AnalyticsEngineDataPoint[] {
  const mark = findMark(item.logs);
  const route = mark?.route ?? eventLabel(item.event);
  const blobs = [route, item.outcome, mark?.txId ?? "", mark?.start ?? "warm"];
  const doubles = [item.cpuTime, item.wallTime, item.eventTimestamp ?? now];
  const points: AnalyticsEngineDataPoint[] = [{ blobs, doubles, indexes: [item.scriptName ?? ""] }];
  if (item.cpuTime > P99_LINE_MS) points.push({ blobs, doubles, indexes: [OVER_LINE_INDEX] });
  if (item.cpuTime > CPU_LIMIT_MS) points.push({ blobs, doubles, indexes: [OVER_BUDGET_INDEX] });
  return points;
}
