// The decision of the CPU budget gate (Task 1.9; interim source since 2026-12-14, Task 2.10), separate from the
// SQL API queries in check-cpu-budget.ts so it can be unit-tested (cpu-gate.test.ts).
//
// Source: the account's SQL API datasets `events.workersInvocations` (the staging Worker) and
// `events.durableObjectsInvocations` (its Durable Objects), with `cpuTimeUs` (µs) per invocation. They carry no
// route, so this gate judges invocations, not routes. Rules, for the invocations in one load window:
//   - a Worker invocation is cold when `startupCpuTimeUs > 0` (the first one on a new isolate; its startup CPU
//     is reported there and is not part of `cpuTimeUs`), warm otherwise;
//   - a warm invocation fails above WARM_CAP_US (20 ms): a real regression;
//   - the 10 ms rule (WARM_LIMIT_US, the Free plan's limit) is a share: the window fails when more than
//     OVER_LIMIT_SHARE (1 %) of its warm invocations are over 10 ms, counted by `sampleInterval`, so the share is
//     of the invocations the rows stand for, not of stored rows. Garbage collection put single warm requests at
//     10.9 to 15.6 ms on staging (2026-12-14, controller ruling; plan Task 2.11 cuts those spikes): one of them
//     does not turn CI red, a route that is over 10 ms as a rule does;
//   - a cold invocation fails above COLD_CAP_US (50 ms: a startup or bundle-size regression guard). Fresh
//     isolates put 7 to 16 ms on 1 to 3 ms routes on staging, so the warm rules count warm invocations only;
//   - a Durable Object row has no startup column, so it cannot be told cold: every object invocation is held to
//     the two warm rules. load-staging.ts wakes each object in its warm-up, so a cold object in the window is
//     rare;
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
// `waitDecision` decides when the check stops waiting for rows to become queryable. The sampled `count()` is an
// estimate that can land a little below what the load made and stay there (490 of 495 on 2026-12-14), so under
// sampling the wait ends on a plateau of the raw row count, not on reaching the exact count (it once did, f4cc56d).

/** The Free plan's CPU limit per invocation, in µs: at most `OVER_LIMIT_SHARE` of warm invocations above it. */
export const WARM_LIMIT_US = 10_000;
/** The share of a window's warm invocations allowed over `WARM_LIMIT_US`. */
export const OVER_LIMIT_SHARE = 0.01;
/** CPU above which any warm invocation fails, in µs. */
export const WARM_CAP_US = 20_000;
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

/** Warm invocations (a Worker row without startup CPU, or any object row) and how many of them are over 10 ms. */
export type WarmTally = {
  /** Warm invocations the rows stand for (sum of `sampleInterval`). */
  invocations: number;
  /** Of those, over `WARM_LIMIT_US` (sum of the over rows' `sampleInterval`). */
  overLimit: number;
  /** `overLimit / invocations`, 0 with none. */
  share: number;
};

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
  /** Warm invocations over 10 ms, and their share of the group's warm invocations. */
  over10: number;
  over10Share: number;
};

export type GateResult = { summary: Summary[]; warm: WarmTally; failures: string[] };

const ms = (us: number) => Math.round(us / 10) / 100;
const percent = (share: number) => `${Math.round(share * 10_000) / 100} %`;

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

/** The warm invocations among `list` and how many are over 10 ms, each row counted by its sample interval. */
export function warmTally(list: readonly Invocation[]): WarmTally {
  let invocations = 0;
  let overLimit = 0;
  for (const i of list) {
    if (isCold(i)) continue;
    invocations += i.weight;
    if (i.cpuUs > WARM_LIMIT_US) overLimit += i.weight;
  }
  return { invocations, overLimit, share: invocations === 0 ? 0 : overLimit / invocations };
}

function describe(i: Invocation): string {
  const start = i.source === "object" ? "object, no cold flag" : isCold(i) ? `cold, startup ${ms(i.startupUs!)} ms` : "warm";
  return `${i.source} ${i.type} at ${i.at} UTC: ${ms(i.cpuUs)} ms CPU (${start}), status ${i.status}, stands for ${i.weight}`;
}

/**
 * Applies the rules above to one window's stored rows. `expectObjects` says whether the load drove any object
 * invocations, so that an empty object dataset fails.
 */
export function evaluateGate(worker: readonly Invocation[], object: readonly Invocation[], expectObjects = true): GateResult {
  const failures: string[] = [];
  if (worker.length === 0) failures.push("no Worker invocations in the window: is the window right, and is the dataset ingesting?");
  if (expectObjects && object.length === 0) failures.push("no Durable Object invocations in the window, though the load drove some");
  const all = [...worker, ...object];
  for (const i of all) {
    if (i.status.startsWith("exceeded")) failures.push(`limit exceeded: ${describe(i)}`);
    else if (isCold(i) ? i.cpuUs > COLD_CAP_US : i.cpuUs > WARM_CAP_US) {
      failures.push(`${isCold(i) ? `cold start over the ${ms(COLD_CAP_US)} ms cap` : `warm over the ${ms(WARM_CAP_US)} ms cap`}: ${describe(i)}`);
    }
  }
  const warm = warmTally(all);
  if (warm.share > OVER_LIMIT_SHARE) {
    const over = all
      .filter((i) => !isCold(i) && i.cpuUs > WARM_LIMIT_US)
      .map(describe)
      .join("; ");
    failures.push(
      `${warm.overLimit} of ${warm.invocations} warm invocations over ${ms(WARM_LIMIT_US)} ms (${percent(warm.share)}), more than ${percent(OVER_LIMIT_SHARE)}: ${over}`,
    );
  }

  const groups = new Map<string, Invocation[]>();
  for (const i of all) {
    const key = `${i.source} ${i.type}`;
    const list = groups.get(key);
    if (list) list.push(i);
    else groups.set(key, [i]);
  }
  const maxMs = (list: Invocation[]) => (list.length === 0 ? null : ms(Math.max(...list.map((i) => i.cpuUs))));
  const summary = [...groups.values()]
    .map((list): Summary => {
      const cold = list.filter(isCold);
      const tally = warmTally(list);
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
        over10: tally.overLimit,
        over10Share: tally.share,
      };
    })
    .sort((a, b) => a.source.localeCompare(b.source) || a.type.localeCompare(b.type));
  return { summary, warm, failures };
}

export type Represented = { worker: number; object: number };

/** One dataset at one poll: the invocations its rows stand for (`count()`), and how many stored rows that is. */
export type DatasetCount = { represented: number; rows: number };

/** One poll of both datasets. */
export type Poll = { worker: DatasetCount; object: DatasetCount };

export type WaitDecision = { action: "done"; reason: string } | { action: "wait" } | { action: "fail"; reason: string };

/** Under sampling, the share of the expected invocations the rows must stand for before a plateau may end the wait. */
export const SAMPLED_FLOOR = 0.9;
/** Under sampling, how many consecutive polls with the same raw row count make a plateau (two without growth). */
const PLATEAU_POLLS = 3;

/** `null`: this dataset is settled; otherwise why it is not. */
function datasetShortfall(name: string, history: readonly DatasetCount[], expected: number): string | null {
  const now = history[history.length - 1]!;
  if (now.represented >= expected) return null;
  const of = `${name}: rows stand for ${now.represented} of ${expected} invocations`;
  // Sampled when the rows stand for more invocations than there are rows. An exact count has no such excuse: a
  // plateau short of it only means ingestion stopped early, and the missing rows could be the ones over the limit.
  if (now.represented === now.rows) return `${of}, no sampling observed`;
  if (now.represented < SAMPLED_FLOOR * expected) return `${of}, under ${SAMPLED_FLOOR * 100} % of them`;
  const recent = history.slice(-PLATEAU_POLLS);
  if (recent.length < PLATEAU_POLLS || recent.some((d) => d.rows !== now.rows)) {
    return `${name}: rows still growing (${now.rows} stored, standing for ${now.represented} of ${expected} invocations)`;
  }
  return null;
}

/**
 * Whether to stop waiting for the window's rows, from the polls so far (the last is now). A dataset is settled when
 * its rows stand for at least the invocations the load made (other traffic in the window only adds), or, when it
 * is sampled (the rows stand for more invocations than there are rows), once its raw row count has not grown over
 * two consecutive polls and the rows stand for at least 90 % of them: the sampled `count()` is an estimate that can
 * land below the exact count and stay there. Done when both are settled; otherwise it waits, and at the deadline
 * fails with each unsettled dataset's reason, because the missing rows could be the ones over the limit.
 */
export function waitDecision(history: readonly Poll[], expected: Represented, atDeadline: boolean): WaitDecision {
  const unsettled = [
    datasetShortfall("Worker", history.map((p) => p.worker), expected.worker),
    datasetShortfall("object", history.map((p) => p.object), expected.object),
  ].filter((reason): reason is string => reason !== null);
  const now = history[history.length - 1]!;
  if (unsettled.length === 0) {
    return {
      action: "done",
      reason: `rows stand for ${now.worker.represented} Worker and ${now.object.represented} object invocations (${now.worker.rows} and ${now.object.rows} rows) against the ${expected.worker} and ${expected.object} the load made`,
    };
  }
  if (!atDeadline) return { action: "wait" };
  return { action: "fail", reason: `gave up waiting: ${unsettled.join("; ")}` };
}
