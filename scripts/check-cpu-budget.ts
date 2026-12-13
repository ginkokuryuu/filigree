// The CPU budget gate (Task 1.9), run by CI deploy-staging after scripts/load-staging.ts:
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso>
//     [--min-invocations <n>] [--require-p99 <route>,<route>,…]
// Reads the staging Tail Worker's points (apps/worker/src/tail/trace.ts) through the Analytics Engine SQL API
// for invocations at or after `--since`, and exits 1 when the rules in cpu-gate.ts fail: any invocation over
// the 10 ms limit (an `over-budget` point); on a route with at least 100 invocations, more than 1 % of them
// over 7 ms (`over-line` points, counted against the sum of the route's `_sample_interval`); or no points at
// all. Over-budget and over-line points are written under their own indexes so that sampling keeps them; they
// are never counted as invocations. The table it prints (weighted percentiles, for reading only) says which
// routes were p99-gated; `--require-p99` (from load-staging.ts) names routes that must be, so lost points
// cannot turn a route's over-line rule off.
//
// `--since` is compared with each invocation's own time (double3), not the point's write time, so warm-ups
// sent before it stay out even when their points are written after it. Points take a while to become
// queryable: with `--min-invocations` (load-staging.ts's count of the Worker and object invocations it
// caused) the check first waits, up to 5 minutes, until the points represent that many invocations, then
// 30 s more for stragglers. At the deadline a shortfall fails, unless Analytics Engine is observed sampling
// (row count ≠ sum of `_sample_interval`), when 90 % is accepted with a warning (cpu-gate.ts `waitDecision`).
// The token needs Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
import { parseArgs } from "node:util";
import {
  CPU_LIMIT_MS,
  evaluateGate,
  P99_LINE_MS,
  P99_MIN_INVOCATIONS,
  waitDecision,
  type Point,
  type Progress,
} from "./cpu-gate.ts";

const OVER_BUDGET_INDEX = "over-budget";
const OVER_LINE_INDEX = "over-line";
/** The regular, one-per-invocation points: every index but the two counted ones. */
const REGULAR = `index1 NOT IN ('${OVER_BUDGET_INDEX}', '${OVER_LINE_INDEX}')`;
const MAX_POINTS = 10_000;
const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
const SETTLE_MS = 30_000;

const { values } = parseArgs({
  options: {
    since: { type: "string" },
    "min-invocations": { type: "string", default: "0" },
    "require-p99": { type: "string", default: "" },
    dataset: { type: "string", default: "filigree_staging_cpu" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const sinceMs = values.since === undefined ? NaN : Date.parse(values.since);
if (!Number.isFinite(sinceMs)) {
  fail("Usage: node scripts/check-cpu-budget.ts --since <iso> [--min-invocations <n>] [--dataset <name>]");
}
const minInvocations = Number(values["min-invocations"]);
if (!Number.isInteger(minInvocations) || minInvocations < 0) fail("--min-invocations must be a non-negative integer");
const requireP99 = values["require-p99"]!.split(",").map((r) => r.trim()).filter((r) => r !== "");
const dataset = values.dataset!;
if (!/^\w+$/.test(dataset)) fail(`bad dataset name "${dataset}"`);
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
  for (;;) {
    const now = await progress();
    console.error(`points represent ${now.represented} of ${minInvocations} expected invocations (${now.points} points)`);
    const decision = waitDecision(now, minInvocations, Date.now() + POLL_MS > deadline);
    if (decision.action === "done") break;
    if (decision.action === "fail") fail(decision.reason);
    if (decision.action === "proceed") {
      console.error(`warning: ${decision.warning}`);
      break;
    }
    await sleep(POLL_MS);
  }
  await sleep(SETTLE_MS);
}

type RawPoint = Record<keyof Point, string | number>;

const columns = `blob1 AS route, blob2 AS outcome, blob3 AS txId, double1 AS cpu, double2 AS wall, double3 AS at, _sample_interval AS weight`;
const toPoint = (r: RawPoint): Point => ({
  route: String(r.route),
  outcome: String(r.outcome),
  txId: String(r.txId),
  cpu: Number(r.cpu),
  wall: Number(r.wall),
  at: Number(r.at),
  weight: Number(r.weight),
});
const pointsWhere = async (indexTest: string): Promise<Point[]> =>
  (await query<RawPoint>(`SELECT ${columns} FROM ${dataset} WHERE ${indexTest} AND ${window} LIMIT ${MAX_POINTS}`)).map(toPoint);

const overBudget = await pointsWhere(`index1 = '${OVER_BUDGET_INDEX}'`);
const overLine = await pointsWhere(`index1 = '${OVER_LINE_INDEX}'`);
const points = await pointsWhere(REGULAR);
if (points.length >= MAX_POINTS || overLine.length >= MAX_POINTS) fail(`${points.length} points since ${values.since}: too many to check; use a later --since`);

const { routes, failures } = evaluateGate({ points, overLine, overBudget }, requireP99);
if (routes.length > 0) console.table(routes);
const gated = routes.filter((r) => r.p99Gated).map((r) => r.route);
const ungated = routes.filter((r) => !r.p99Gated).map((r) => r.route);
console.log(`p99-gated (≥ ${P99_MIN_INVOCATIONS} invocations): ${gated.length > 0 ? gated.join(", ") : "none"}`);
console.log(`10 ms rule only (< ${P99_MIN_INVOCATIONS} invocations): ${ungated.length > 0 ? ungated.join(", ") : "none"}`);

if (failures.length > 0) fail(`CPU budget check failed since ${values.since}:\n  ${failures.join("\n  ")}`);
console.log(
  `CPU budget check passed: ${points.length} points over ${routes.length} routes since ${values.since}, ` +
    `none over ${CPU_LIMIT_MS} ms, at most 1 % over ${P99_LINE_MS} ms on every p99-gated route`,
);
