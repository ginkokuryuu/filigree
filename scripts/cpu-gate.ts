// The decision of the CPU budget gate (Task 1.9; interim source since 2026-12-14, Task 2.10), separate from the
// SQL API queries in check-cpu-budget.ts so it can be unit-tested (cpu-gate.test.ts).
//
// Source: the account's SQL API datasets `events.workersInvocations` (the staging Worker) and
// `events.durableObjectsInvocations` (its Durable Objects), with `cpuTimeUs` (µs) per invocation. They carry no
// route, so this gate judges invocations, not routes. Rules, for the invocations in one load window:
//   - a Worker invocation is cold when `startupCpuTimeUs > 0` (the first one on a new isolate; its startup CPU
//     is reported there and is not part of `cpuTimeUs`), warm otherwise;
//   - a warm invocation fails above WARM_LIMIT_US (10 ms, the Free plan's limit);
//   - a cold invocation fails above COLD_CAP_US (50 ms: a startup or bundle-size regression guard). Fresh
//     isolates put 7 to 16 ms on 1 to 3 ms routes on staging, so the 10 ms rule counts warm invocations only;
//   - a Durable Object row has no startup column, so it cannot be told cold: every object invocation is held to
//     the warm rule. load-staging.ts wakes each object in its warm-up, so a cold object in the window is rare,
//     and a failure from one is a false alarm a reader can see in the table;
//   - an invocation whose `status` says it exceeded a limit (`exceededCpu` and the like) fails whatever its CPU;
//   - no Worker rows at all, or no object rows when the load drove objects, fails (never pass on missing data).
// Not done here: the per-route rule (at most 1 % of a route's invocations over 7 ms) needs a route label, which
// these datasets lack. Task 2.10 brings it back on Workers Logs, joined on the route marks.
//
// Sampling (an honest limit). Both datasets keep a sample of the invocations: each stored row has a
// `sampleInterval`, the number of invocations it stands for, and the SQL API's `count()` sums those intervals.
// On a staging run (2026-12-14) 264 Worker rows stood for the 369 requests sent: `count()` was exactly 369, but
// 105 invocations had no row of their own. So the rules judge every stored row, and an invocation over the limit
// can be sampled away; the printed table shows how many rows stood for how many invocations. Task 2.10's Workers
// Logs source (head sampling 1) sees every invocation.
//
// `waitDecision` decides when the check stops waiting for rows to become queryable.

/** The Free plan's CPU limit per invocation, in µs. */
export const WARM_LIMIT_US = 10_000;
/** CPU above which a cold Worker invocation (an isolate's first) fails, in µs. */
export const COLD_CAP_US = 50_000;
/**
 * Invocations a route needs before Task 2.10's per-route p99 rule applies (below 100, nearest-rank p99 is the
 * maximum). load-staging.ts drives its snapshot, `/api/me` and sign-out routes past it and prints their counts.
 */
export const P99_MIN_INVOCATIONS = 100;

export type Source = "worker" | "object";

/** One stored row of either dataset. `startupUs` is null for an object row (that dataset has no startup column). */
export type Invocation = {
  source: Source;
  /** The row's `timestamp` as the API returns it (UTC, whole seconds). */
  at: string;
  /** `invocationType`: fetch for the Worker; http, jsrpc, hibernation or alarm for an object. */
  type: string;
  status: string;
  cpuUs: number;
  startupUs: number | null;
  /** `sampleInterval`: how many invocations this row stands for. */
  weight: number;
};

/** A row from check-cpu-budget.ts's SELECT (numbers may come back as strings). */
export function invocationFromRow(source: Source, row: Record<string, unknown>): Invocation {
  return {
    source,
    at: String(row.timestamp),
    type: String(row.invocationType),
    status: String(row.status),
    cpuUs: Number(row.cpuTimeUs),
    startupUs: source === "worker" ? Number(row.startupCpuTimeUs ?? 0) : null,
    weight: Number(row.sampleInterval ?? 1),
  };
}

/** Only a Worker row can be cold; an object row has no startup column (see above). */
export const isCold = (i: Invocation): boolean => i.startupUs !== null && i.startupUs > 0;

export type Summary = {
  source: Source;
  type: string;
  /** Stored rows. */
  rows: number;
  /** The invocations they stand for (sum of `sampleInterval`). */
  invocations: number;
  /** Rows of cold invocations. */
  cold: number;
  /** Nearest-rank percentiles of the rows' CPU, each row counted `weight` times. */
  p50Ms: number;
  p99Ms: number;
  maxWarmMs: number | null;
  maxColdMs: number | null;
};

export type GateResult = { summary: Summary[]; failures: string[] };

const ms = (us: number) => Math.round(us / 10) / 100;

/** Nearest-rank percentile of the rows' CPU in ms, each row counted `weight` times. `list` must not be empty. */
export function percentileMs(list: readonly Invocation[], q: number): number {
  const sorted = [...list].sort((a, b) => a.cpuUs - b.cpuUs);
  const rank = Math.ceil(q * sorted.reduce((sum, i) => sum + i.weight, 0));
  let seen = 0;
  for (const i of sorted) {
    seen += i.weight;
    if (seen >= rank) return ms(i.cpuUs);
  }
  return ms(sorted[sorted.length - 1]!.cpuUs);
}

function describe(i: Invocation): string {
  const start = i.source === "object" ? "object, no cold flag" : isCold(i) ? `cold, startup ${ms(i.startupUs!)} ms` : "warm";
  return `${i.source} ${i.type} at ${i.at} UTC: ${ms(i.cpuUs)} ms CPU (${start}), status ${i.status}`;
}

/**
 * Applies the rules above to one window's stored rows. `expectObjects` says whether the load drove any object
 * invocations, so that an empty object dataset fails.
 */
export function evaluateGate(worker: readonly Invocation[], object: readonly Invocation[], expectObjects = true): GateResult {
  const failures: string[] = [];
  if (worker.length === 0) failures.push("no Worker invocations in the window: is the window right, and is the dataset ingesting?");
  if (expectObjects && object.length === 0) failures.push("no Durable Object invocations in the window, though the load drove some");
  for (const i of [...worker, ...object]) {
    if (i.status.startsWith("exceeded")) failures.push(`limit exceeded: ${describe(i)}`);
    else if (isCold(i) ? i.cpuUs > COLD_CAP_US : i.cpuUs > WARM_LIMIT_US) {
      failures.push(`${isCold(i) ? `cold start over the ${ms(COLD_CAP_US)} ms cap` : `over the ${ms(WARM_LIMIT_US)} ms limit`}: ${describe(i)}`);
    }
  }

  const groups = new Map<string, Invocation[]>();
  for (const i of [...worker, ...object]) {
    const key = `${i.source} ${i.type}`;
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  }
  const maxMs = (list: Invocation[]) => (list.length === 0 ? null : ms(Math.max(...list.map((i) => i.cpuUs))));
  const summary = [...groups.values()]
    .map((list): Summary => {
      const cold = list.filter(isCold);
      return {
        source: list[0]!.source,
        type: list[0]!.type,
        rows: list.length,
        invocations: list.reduce((sum, i) => sum + i.weight, 0),
        cold: cold.length,
        p50Ms: percentileMs(list, 0.5),
        p99Ms: percentileMs(list, 0.99),
        maxWarmMs: maxMs(list.filter((i) => !isCold(i))),
        maxColdMs: maxMs(cold),
      };
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.type.localeCompare(b.type));
  return { summary, failures };
}

export type Represented = { worker: number; object: number };

export type WaitDecision = { action: "done"; reason: string } | { action: "wait" } | { action: "fail"; reason: string };

/**
 * Whether to stop waiting for the window's rows, from the invocations each dataset's rows stand for so far (the
 * SQL API's `count()`, a sum of sample intervals): done once both reach what the load made (other traffic in the
 * window only adds); at the deadline a shortfall fails, because the missing rows could be the ones over the
 * limit.
 */
export function waitDecision(represented: Represented, expected: Represented, atDeadline: boolean): WaitDecision {
  if (represented.worker >= expected.worker && represented.object >= expected.object) {
    return {
      action: "done",
      reason: `rows stand for ${represented.worker} Worker and ${represented.object} object invocations, at least the ${expected.worker} and ${expected.object} the load made`,
    };
  }
  if (!atDeadline) return { action: "wait" };
  return {
    action: "fail",
    reason: `gave up waiting: rows stand for ${represented.worker} of ${expected.worker} Worker and ${represented.object} of ${expected.object} object invocations`,
  };
}
