// The decision of the CPU budget gate (Task 1.9), separate from the Analytics Engine queries in
// check-cpu-budget.ts so it can be unit-tested (cpu-gate.test.ts).
//
// Inputs, for one measured window: the regular per-invocation points (sampled by Analytics Engine, each
// standing for `weight` = `_sample_interval` invocations), and the over-line (> 7 ms) and over-budget (> 10 ms)
// points, written under their own indexes so that they are rare and not sampled away. Rules:
//   - any over-budget point (an invocation above the 10 ms limit) fails;
//   - a "p99-gated" route, one whose regular points represent at least P99_MIN_INVOCATIONS invocations,
//     fails when more than 1 % of its invocations are over 7 ms: its over-line points are counted (never as
//     invocations) against the sum of its regular points' weights. This is p99 ≤ 7 without reading a
//     percentile off sampled points: one sampled outlier of weight 4 is ~4 % of a 100-invocation route and
//     would flip a weighted p99 (staging run 49061551237). Below 100 invocations 1 % is under one
//     invocation, which would make it a 7 ms rule on every invocation (page sizes leave up to 1 % above 7 by
//     design), so such a route is gated by the 10 ms rule alone;
//   - no points at all fails (the check must not pass on missing data);
//   - a route the load meant to p99-gate (`requireP99`) that is missing or under 100 invocations fails, so lost
//     or late points cannot quietly turn its p99 rule off.
//
// `waitDecision` decides when the check stops waiting for points to become queryable.

export const CPU_LIMIT_MS = 10;
export const P99_LINE_MS = 7;
/** Invocations a route needs before its p99 is gated: below 100, nearest-rank p99 is the maximum. */
export const P99_MIN_INVOCATIONS = 100;
/** Share of a p99-gated route's invocations allowed over `P99_LINE_MS`. */
export const OVER_LINE_SHARE = 0.01;

/** One Analytics Engine point; `weight` is its `_sample_interval` (how many invocations it stands for). */
export type Point = { route: string; outcome: string; txId: string; cpu: number; wall: number; at: number; weight: number };

export type RouteSummary = {
  route: string;
  invocations: number;
  points: number;
  p50: number;
  p99: number;
  max: number;
  /** Invocations over `P99_LINE_MS` (the route's over-line points). */
  over7: number;
  /** True when the route had enough invocations for the over-line rule to apply. */
  p99Gated: boolean;
};

export type GateResult = { routes: RouteSummary[]; failures: string[] };

/** The window's points: regular (sampled) ones, and the over-line and over-budget ones (counted only). */
export type GateInput = { points: readonly Point[]; overLine: readonly Point[]; overBudget: readonly Point[] };

/** Share of the expected invocations accepted at the wait deadline, and only when sampling is observed. */
export const SAMPLED_SHORTFALL_OK = 0.9;

/** What the points written so far show: `represented` = sum of `_sample_interval`, `points` = count of rows. */
export type Progress = { represented: number; points: number };

export type WaitDecision =
  | { action: "done" }
  | { action: "wait" }
  | { action: "proceed"; warning: string }
  | { action: "fail"; reason: string };

/**
 * Whether to stop waiting. Done once the points represent `expected` invocations. At the deadline a
 * shortfall is accepted (with a warning) only when Analytics Engine is observed sampling (`points` differs
 * from `represented`, so the represented count is an estimate) and the estimate reaches
 * `SAMPLED_SHORTFALL_OK` of `expected`. Without sampling every point is its own invocation, so a shortfall
 * is ingestion lag and fails: points still missing could be the over-budget ones.
 */
export function waitDecision(progress: Progress, expected: number, atDeadline: boolean): WaitDecision {
  const { represented, points } = progress;
  if (represented >= expected) return { action: "done" };
  if (!atDeadline) return { action: "wait" };
  const sampled = points !== represented;
  if (sampled && represented >= SAMPLED_SHORTFALL_OK * expected) {
    return {
      action: "proceed",
      warning: `points represent ${represented} of ${expected} invocations (${points} points, sampled estimate); going on`,
    };
  }
  return {
    action: "fail",
    reason:
      `gave up waiting: points represent ${represented} invocations (${points} points), expected ${expected}` +
      (sampled ? "" : "; no sampling observed, so the rest is ingestion lag"),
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
 * Applies the rules above. `requireP99` names the routes that must end up p99-gated. The weighted
 * percentiles in the summaries are for the printed table only; no rule reads them.
 */
export function evaluateGate(input: GateInput, requireP99: readonly string[] = []): GateResult {
  const { points, overLine, overBudget } = input;
  const failures: string[] = [];
  const over7 = new Map<string, number>();
  for (const p of overLine) over7.set(p.route, (over7.get(p.route) ?? 0) + 1);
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
      const invocations = ps.reduce((sum, p) => sum + p.weight, 0);
      const overLineCount = over7.get(route) ?? 0;
      const p99Gated = invocations >= P99_MIN_INVOCATIONS;
      if (p99Gated && overLineCount > OVER_LINE_SHARE * invocations) {
        failures.push(
          `${route}: ${overLineCount} of ${invocations} invocations over ${P99_LINE_MS} ms, more than ${OVER_LINE_SHARE * 100} % (p99 above ${P99_LINE_MS} ms)`,
        );
      }
      return {
        route,
        invocations,
        points: ps.length,
        p50: weightedPercentile(ps, 0.5),
        p99: weightedPercentile(ps, 0.99),
        max: Math.max(...ps.map((p) => p.cpu)),
        over7: overLineCount,
        p99Gated,
      };
    });

  for (const route of requireP99) {
    const summary = routes.find((r) => r.route === route);
    if (!summary) failures.push(`${route}: meant to be p99-gated, but it has no points`);
    else if (!summary.p99Gated) {
      failures.push(`${route}: meant to be p99-gated, but it has only ${summary.invocations} invocations (< ${P99_MIN_INVOCATIONS})`);
    }
  }

  for (const p of overBudget) {
    failures.push(
      `over budget: ${p.route} ${p.cpu} ms CPU (limit ${CPU_LIMIT_MS}), ${p.wall} ms wall, outcome ${p.outcome}` +
        `${p.txId ? `, tx ${p.txId}` : ""}, at ${new Date(p.at).toISOString()}`,
    );
  }
  return { routes, failures };
}
