// The decision of the CPU budget gate (Task 1.9), separate from the Analytics Engine queries in
// check-cpu-budget.ts so it can be unit-tested (cpu-gate.test.ts).
//
// Inputs, for one measured window: the regular per-invocation points (sampled by Analytics Engine, each
// standing for `weight` = `_sample_interval` invocations), the over-line (> 7 ms) and over-budget (> 10 ms)
// points, written under their own indexes so that they are rare and not sampled away, and the route counts:
// the exact number of invocations scripts/load-staging.ts drove on each route it gives at least
// P99_MIN_INVOCATIONS (`routeCounts`, its known n). Every point says whether its invocation was cold (the first
// one an isolate handled; blob4 = "cold") or warm (blob4 = "warm", or no blob4 from a deploy before the flag).
// Fresh-isolate startup put 2 to 3 invocations per staging run at 8 to 24 ms on routes whose median is 1 to
// 2 ms, so the 10 ms and 7 ms rules count warm invocations only. Rules:
//   - any warm over-budget point (an invocation above the 10 ms limit) fails;
//   - a cold invocation fails only above COLD_CAP_MS (a startup or bundle-size regression);
//   - a listed route ("p99-gated") fails when more than 1 % of its known n is over 7 ms: its warm over-line
//     points, each counted by its `_sample_interval` so the count stays exact even if they were sampled, against
//     n. n stays the load's count, colds included, which only makes the rule slightly stricter.
//     This is p99 ≤ 7 without reading a percentile off sampled points (one sampled outlier of weight 4 is ~4 %
//     of a 100-invocation route; staging run 49061551237), and without deciding the ≥ 100 threshold from
//     sampled points either: 110 requests sampled ~1 in 5 were estimated at 94 (staging run 49064644563);
//   - an unlisted route is gated by the 10 ms rule alone. Below 100 invocations 1 % is under one invocation,
//     which would make it a 7 ms rule on every invocation (page sizes leave up to 1 % above 7 by design);
//   - no points at all fails (the check must not pass on missing data);
//   - a listed route with no points fails: its label matches no route mark, or its points are lost, and
//     either would quietly turn its over-line rule off.
// The sampled estimate (sum of `_sample_interval`), the weighted percentiles and the cold columns are for the
// printed table only.
//
// `waitDecision` decides when the check stops waiting for points to become queryable.

export const CPU_LIMIT_MS = 10;
export const P99_LINE_MS = 7;
/** Invocations a route needs before its p99 is gated: below 100, nearest-rank p99 is the maximum. */
export const P99_MIN_INVOCATIONS = 100;
/** Share of a p99-gated route's invocations allowed over `P99_LINE_MS`. */
export const OVER_LINE_SHARE = 0.01;
/** CPU above which a cold invocation (an isolate's first) fails; below it, colds are exempt from both rules. */
export const COLD_CAP_MS = 50;
/** blob4 of a cold invocation's points (apps/worker/src/tail/trace.ts); anything else is warm. */
export const COLD = "cold";

/**
 * One Analytics Engine point; `weight` is its `_sample_interval` (how many invocations it stands for), `cold`
 * whether its invocation was the first its isolate handled.
 */
export type Point = { route: string; outcome: string; txId: string; cpu: number; wall: number; at: number; weight: number; cold: boolean };

/**
 * A point from one SQL API row (check-cpu-budget.ts's columns; numbers may come back as strings). `start` is
 * blob4: only "cold" is cold, so a point from before the flag (no blob4, read back as "") is warm.
 */
export function pointFromRow(row: Record<string, unknown>): Point {
  return {
    route: String(row.route),
    outcome: String(row.outcome),
    txId: String(row.txId),
    cpu: Number(row.cpu),
    wall: Number(row.wall),
    at: Number(row.at),
    weight: Number(row.weight),
    cold: row.start === COLD,
  };
}

/** Exact invocation counts by route mark, for the routes the load drove to at least `P99_MIN_INVOCATIONS`. */
export type RouteCounts = ReadonlyMap<string, number>;

export type RouteSummary = {
  route: string;
  /** Sum of the regular points' `_sample_interval`: an estimate under sampling, for display only. */
  estimatedInvocations: number;
  /** The route's exact invocation count from `routeCounts`, or null when it is not listed. */
  knownN: number | null;
  points: number;
  p50: number;
  p99: number;
  max: number;
  /** Warm invocations over `P99_LINE_MS` (the route's warm over-line points, by `_sample_interval`). */
  over7: number;
  /** Cold invocations among the regular points (sum of `_sample_interval`: an estimate under sampling). */
  cold: number;
  /** The highest CPU of a cold invocation seen in any of the route's points, or null when none was cold. */
  maxCold: number | null;
  /** True when the route is listed in `routeCounts`, so the over-line rule applies. */
  p99Gated: boolean;
};

export type GateResult = { routes: RouteSummary[]; failures: string[] };

/** The window's points: regular (sampled) ones, and the over-line and over-budget ones (counted only). */
export type GateInput = { points: readonly Point[]; overLine: readonly Point[]; overBudget: readonly Point[] };

/**
 * Parses `--route-counts`: a JSON object from route mark to its exact invocation count, each an integer of at
 * least `P99_MIN_INVOCATIONS` (load-staging.ts lists only those). Throws on anything else, so a malformed value
 * can never turn into an empty list (which would gate no route).
 */
export function parseRouteCounts(text: string): Map<string, number> {
  function bad(why: string): never {
    throw new Error(`--route-counts must be a JSON object of route mark to invocation count: ${why}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return bad(`not JSON: ${JSON.stringify(text.slice(0, 80))}`);
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return bad(`got ${JSON.stringify(value)}`);
  const counts = new Map<string, number>();
  for (const [route, n] of Object.entries(value)) {
    if (route.trim() === "") bad("empty route");
    if (typeof n !== "number" || !Number.isInteger(n) || n < P99_MIN_INVOCATIONS) {
      bad(`${JSON.stringify(route)}: ${JSON.stringify(n)} is not an integer ≥ ${P99_MIN_INVOCATIONS}`);
    }
    counts.set(route, n);
  }
  return counts;
}

/** What the points written so far show at one poll: `represented` = sum of `_sample_interval`, `points` = count of rows. */
export type Progress = { represented: number; points: number };

/** Polls in a row, the last one included, whose row count must be equal for a sampled run to count as settled. */
export const PLATEAU_POLLS = 3;

export type WaitDecision = { action: "done"; reason: string } | { action: "wait" } | { action: "fail"; reason: string };

/**
 * Whether to stop waiting, from every poll so far (`history`, oldest first, the last one now).
 *
 * Without sampling (the latest poll's row count equals its represented count) every point is one invocation:
 * done once they reach `expected`; at the deadline a shortfall fails, because it is ingestion lag and the
 * missing points could be the over-budget ones. Zero points are never sampled, so they fail here too.
 *
 * Under sampling the represented count is a noisy estimate (about ±9 % on a staging run) that may never reach
 * `expected`, or may overshoot it while points are still arriving, so it decides nothing. The raw row count is
 * not distorted by sampling: once it has not grown over two consecutive polls (`PLATEAU_POLLS` equal counts,
 * 30 s at a 15 s poll), ingestion has settled and the wait is done. A row count still growing at the deadline
 * fails: points are still arriving, and the missing ones could be the over-budget ones (final review C, I1).
 */
export function waitDecision(history: readonly Progress[], expected: number, atDeadline: boolean): WaitDecision {
  const now = history[history.length - 1] ?? { represented: 0, points: 0 };
  const { represented, points } = now;
  if (points === represented) {
    if (represented >= expected) return { action: "done", reason: `${points} points, as expected` };
    if (!atDeadline) return { action: "wait" };
    return {
      action: "fail",
      reason: `gave up waiting: ${points} points, expected ${expected}; no sampling observed, so the rest is ingestion lag`,
    };
  }
  const recent = history.slice(-PLATEAU_POLLS);
  if (recent.length === PLATEAU_POLLS && recent.every((p) => p.points === points)) {
    return {
      action: "done",
      reason: `sampled: ${points} points (an estimated ${represented} of ${expected} invocations) and no new points over two polls`,
    };
  }
  if (!atDeadline) return { action: "wait" };
  return {
    action: "fail",
    reason: `gave up waiting: sampled, and the row count was still growing at the deadline (${points} points, an estimated ${represented} of ${expected} invocations)`,
  };
}

/** Nearest-rank percentile of the points' CPU, each point counted `weight` times. `points` must not be empty. */
export function weightedPercentile(points: readonly Point[], q: number): number {
  const sorted = [...points].sort((a, b) => a.cpu - b.cpu);
  const total = sorted.reduce((sum, p) => sum + p.weight, 0);
  const rank = Math.ceil(q * total);
  let seen = 0;
  for (const p of sorted) {
    seen += p.weight;
    if (seen >= rank) return p.cpu;
  }
  return sorted[sorted.length - 1]!.cpu;
}

/**
 * Applies the rules above. `routeCounts` (from `parseRouteCounts`) lists the p99-gated routes with their
 * exact invocation counts. The estimates and weighted percentiles in the summaries are for the printed table
 * only; no rule reads them.
 */
export function evaluateGate(input: GateInput, routeCounts: RouteCounts = new Map()): GateResult {
  const { points, overLine, overBudget } = input;
  const failures: string[] = [];
  const over7 = new Map<string, number>();
  for (const p of overLine) if (!p.cold) over7.set(p.route, (over7.get(p.route) ?? 0) + p.weight);
  // The over-line and over-budget points are not sampled away, so a cold one over 7 ms always shows here.
  const maxCold = new Map<string, number>();
  for (const p of [...points, ...overLine, ...overBudget]) {
    if (p.cold) maxCold.set(p.route, Math.max(maxCold.get(p.route) ?? -Infinity, p.cpu));
  }
  if (points.length === 0) failures.push("no points: is the Tail Worker attached and writing?");

  const byRoute = new Map<string, Point[]>();
  for (const p of points) {
    const list = byRoute.get(p.route);
    if (list) list.push(p);
    else byRoute.set(p.route, [p]);
  }
  const routes = [...byRoute.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, ps]): RouteSummary => {
      const knownN = routeCounts.get(route) ?? null;
      const overLineCount = over7.get(route) ?? 0;
      if (knownN !== null && overLineCount > OVER_LINE_SHARE * knownN) {
        failures.push(
          `${route}: ${overLineCount} of ${knownN} invocations over ${P99_LINE_MS} ms, more than ${OVER_LINE_SHARE * 100} % (p99 above ${P99_LINE_MS} ms)`,
        );
      }
      return {
        route,
        estimatedInvocations: ps.reduce((sum, p) => sum + p.weight, 0),
        knownN,
        points: ps.length,
        p50: weightedPercentile(ps, 0.5),
        p99: weightedPercentile(ps, 0.99),
        max: Math.max(...ps.map((p) => p.cpu)),
        over7: overLineCount,
        cold: ps.reduce((sum, p) => sum + (p.cold ? p.weight : 0), 0),
        maxCold: maxCold.get(route) ?? null,
        p99Gated: knownN !== null,
      };
    });

  for (const [route, n] of routeCounts) {
    if (!byRoute.has(route)) failures.push(`${route}: listed with known n = ${n}, but it has no points`);
  }

  const detail = (p: Point) =>
    `${p.wall} ms wall, outcome ${p.outcome}${p.txId ? `, tx ${p.txId}` : ""}, at ${new Date(p.at).toISOString()}`;
  for (const p of overBudget) {
    if (!p.cold) failures.push(`over budget: ${p.route} ${p.cpu} ms CPU (limit ${CPU_LIMIT_MS}), ${detail(p)}`);
    else if (p.cpu > COLD_CAP_MS) failures.push(`cold start over cap: ${p.route} ${p.cpu} ms CPU (cold cap ${COLD_CAP_MS}), ${detail(p)}`);
  }
  return { routes, failures };
}
