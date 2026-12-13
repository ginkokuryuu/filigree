// The CPU budget gate (Task 1.9), run by CI deploy-staging after scripts/load-staging.ts. Usage (one line):
//
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso> [--min-invocations <n>] [--route-counts '<json>'] [--dataset <name>]
//
// Reads the staging Tail Worker's points (apps/worker/src/tail/trace.ts) through the Analytics Engine SQL API
// for invocations at or after `--since`, and exits 1 when the rules in cpu-gate.ts fail: any warm invocation
// over the 10 ms limit (an `over-budget` point); any cold one (the first its isolate handled, blob4 = "cold")
// over 50 ms; on a route listed in `--route-counts`, more than 1 % of its known invocation count warm and over
// 7 ms (`over-line` points, each counted by its `_sample_interval`); a listed route with no points; or no
// points at all. `--route-counts` is load-staging.ts's `routeCounts`, a JSON object from route
// mark to the exact number of invocations it drove (only routes with at least 100), so whether a route is
// p99-gated never depends on Analytics Engine's sampled estimate. Over-budget and over-line points are written
// under their own indexes so that sampling keeps them; they are never counted as invocations. The table it
// prints shows the sampled estimate of each route's invocations, the weighted percentiles, the estimated cold
// count and the highest cold CPU, for reading only.
// A bad argument exits 2 with the usage.
//
// `--since` is compared with each invocation's own time (double3), not the point's write time, so warm-ups
// sent before it stay out even when their points are written after it. Points take a while to become
// queryable: with `--min-invocations` (load-staging.ts's count of the Worker and object invocations it
// caused) the check first waits, up to 5 minutes, then 30 s more for stragglers (cpu-gate.ts `waitDecision`).
// Without sampling (row count = sum of `_sample_interval`) it waits until the points reach that count, and a
// shortfall at the deadline fails. When Analytics Engine is observed sampling, the sampled estimate decides
// nothing: the wait ends once the raw row count has not grown over two consecutive polls, and fails if it is
// still growing at the deadline.
// The token needs Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
import { parseArgs } from "node:util";
import { COLD_CAP_MS, CPU_LIMIT_MS, evaluateGate, P99_LINE_MS, parseRouteCounts, pointFromRow, waitDecision, type Point, type Progress } from "./cpu-gate.ts";

const OVER_BUDGET_INDEX = "over-budget";
const OVER_LINE_INDEX = "over-line";
/** The regular, one-per-invocation points: every index but the two counted ones. */
const REGULAR = `index1 NOT IN ('${OVER_BUDGET_INDEX}', '${OVER_LINE_INDEX}')`;
const MAX_POINTS = 10_000;
const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
const SETTLE_MS = 30_000;
const USAGE =
  "Usage: node scripts/check-cpu-budget.ts --since <iso> [--min-invocations <n>] [--route-counts '<json>'] [--dataset <name>]";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** A bad argument: exits 2 with the usage, never as a pass. */
function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

let values: { since?: string; "min-invocations"?: string; "route-counts"?: string; dataset?: string };
try {
  ({ values } = parseArgs({
    options: {
      since: { type: "string" },
      "min-invocations": { type: "string", default: "0" },
      "route-counts": { type: "string" },
      dataset: { type: "string", default: "filigree_staging_cpu" },
    },
  }));
} catch (e) {
  usage(e instanceof Error ? e.message : String(e));
}

const sinceMs = values.since === undefined ? NaN : Date.parse(values.since);
if (!Number.isFinite(sinceMs)) usage("--since must be an ISO timestamp");
const minInvocations = Number(values["min-invocations"]);
if (!Number.isInteger(minInvocations) || minInvocations < 0) usage("--min-invocations must be a non-negative integer");
let routeCounts = new Map<string, number>();
if (values["route-counts"] !== undefined) {
  try {
    routeCounts = parseRouteCounts(values["route-counts"]);
  } catch (e) {
    usage(e instanceof Error ? e.message : String(e));
  }
}
const dataset = values.dataset!;
if (!/^\w+$/.test(dataset)) usage(`bad dataset name "${dataset}"`);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) fail("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set");
const apiBase = process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";

// Every value in these statements is a number or a checked name; nothing user-typed reaches them.
// The `timestamp` bound only narrows the scan (whole days back, plus one); double3 is the real filter.
const days = Math.ceil((Date.now() - sinceMs) / 86_400_000) + 1;
const window = `timestamp > NOW() - INTERVAL '${days}' DAY AND double3 >= ${sinceMs}`;

async function query<T>(sql: string): Promise<T[]> {
  const res = await fetch(`${apiBase}/accounts/${account}/analytics_engine/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: `${sql} FORMAT JSON`,
  });
  const text = await res.text();
  if (!res.ok) fail(`Analytics Engine SQL API: HTTP ${res.status}: ${text.slice(0, 500)}`);
  return (JSON.parse(text) as { data: T[] }).data;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The points written so far: the invocations they represent (`sum(_sample_interval)`) and their row count. */
async function progress(): Promise<Progress> {
  const [row] = await query<{ represented: number | string | null; points: number | string | null }>(
    `SELECT sum(_sample_interval) AS represented, count() AS points FROM ${dataset} WHERE ${REGULAR} AND ${window}`,
  );
  return { represented: Number(row?.represented ?? 0), points: Number(row?.points ?? 0) };
}

if (minInvocations > 0) {
  const deadline = Date.now() + WAIT_MAX_MS;
  const history: Progress[] = [];
  for (;;) {
    const now = await progress();
    history.push(now);
    console.error(`points represent ${now.represented} of ${minInvocations} expected invocations (${now.points} points)`);
    const decision = waitDecision(history, minInvocations, Date.now() + POLL_MS > deadline);
    if (decision.action === "fail") fail(decision.reason);
    if (decision.action === "done") {
      console.error(`done waiting: ${decision.reason}`);
      break;
    }
    await sleep(POLL_MS);
  }
  await sleep(SETTLE_MS);
}

// blob4 is "cold" or "warm"; points written before the flag have none and read back as "" (warm).
const columns = `blob1 AS route, blob2 AS outcome, blob3 AS txId, blob4 AS start, double1 AS cpu, double2 AS wall, double3 AS at, _sample_interval AS weight`;
const pointsWhere = async (indexTest: string): Promise<Point[]> =>
  (await query<Record<string, unknown>>(`SELECT ${columns} FROM ${dataset} WHERE ${indexTest} AND ${window} LIMIT ${MAX_POINTS}`)).map(pointFromRow);

const overBudget = await pointsWhere(`index1 = '${OVER_BUDGET_INDEX}'`);
const overLine = await pointsWhere(`index1 = '${OVER_LINE_INDEX}'`);
const points = await pointsWhere(REGULAR);
const full = Object.entries({ regular: points, "over-line": overLine, "over-budget": overBudget })
  .filter(([, ps]) => ps.length >= MAX_POINTS)
  .map(([kind]) => kind);
if (full.length > 0) {
  fail(`${full.join(", ")} points since ${values.since} reached the ${MAX_POINTS} limit: too many to check; use a later --since`);
}

const { routes, failures } = evaluateGate({ points, overLine, overBudget }, routeCounts);
if (routes.length > 0) {
  console.table(
    routes.map((r) => ({
      route: r.route,
      "known n": r.knownN ?? "",
      "invocations (est.)": r.estimatedInvocations,
      points: r.points,
      p50: r.p50,
      p99: r.p99,
      max: r.max,
      over7: r.over7,
      cold: r.cold,
      "max cold": r.maxCold ?? "",
    })),
  );
}
const gated = [...routeCounts].map(([route, n]) => `${route} (n = ${n})`);
const ungated = routes.filter((r) => !r.p99Gated).map((r) => r.route);
console.log(`p99-gated (known n from --route-counts): ${gated.length > 0 ? gated.join(", ") : "none"}`);
console.log(`10 ms rule only (not listed): ${ungated.length > 0 ? ungated.join(", ") : "none"}`);

if (failures.length > 0) fail(`CPU budget check failed since ${values.since}:\n  ${failures.join("\n  ")}`);
console.log(
  `CPU budget check passed: ${points.length} points over ${routes.length} routes since ${values.since}, ` +
    `no warm invocation over ${CPU_LIMIT_MS} ms, no cold one over ${COLD_CAP_MS} ms, at most 1 % of warm ones over ${P99_LINE_MS} ms on every p99-gated route`,
);
