// The CPU budget gate (Task 1.9), run by CI deploy-staging after scripts/load-staging.ts:
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso> [--min-invocations <n>]
// Reads the staging Tail Worker's points (apps/worker/src/tail/trace.ts) through the Analytics Engine SQL API
// for invocations at or after `--since`, and exits 1 when the rules in cpu-gate.ts fail: any invocation over
// the 10 ms limit (an `over-budget` point, written separately so that sampling keeps it); a p99 above 7 ms on
// a route with at least 100 invocations (nearest-rank, weighted by `_sample_interval`); or no points at all.
// The table it prints says which routes were p99-gated.
//
// `--since` is compared with each invocation's own time (double3), not the point's write time, so warm-ups
// sent before it stay out even when their points are written after it. Points take a while to become
// queryable: with `--min-invocations` (load-staging.ts's count of the Worker and object invocations it
// caused) the check first waits, up to 5 minutes, until the points represent that many invocations, then
// 30 s more for stragglers. `sum(_sample_interval)` is an estimate when Analytics Engine samples, so at the
// deadline 90 % of the count is accepted with a warning.
// The token needs Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
import { parseArgs } from "node:util";
import { CPU_LIMIT_MS, evaluateGate, P99_LINE_MS, P99_MIN_INVOCATIONS, type Point } from "./cpu-gate.ts";

const OVER_BUDGET_INDEX = "over-budget";
const MAX_POINTS = 10_000;
const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
const SETTLE_MS = 30_000;
const SAMPLED_SHORTFALL_OK = 0.9;

const { values } = parseArgs({
  options: {
    since: { type: "string" },
    "min-invocations": { type: "string", default: "0" },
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

/** Invocations the points written so far represent (sampled points weighted by `_sample_interval`). */
async function represented(): Promise<number> {
  const [row] = await query<{ n: number | string | null }>(
    `SELECT sum(_sample_interval) AS n FROM ${dataset} WHERE index1 != '${OVER_BUDGET_INDEX}' AND ${window}`,
  );
  return Number(row?.n ?? 0);
}

if (minInvocations > 0) {
  const deadline = Date.now() + WAIT_MAX_MS;
  for (;;) {
    const n = await represented();
    console.error(`points represent ${n} of ${minInvocations} expected invocations`);
    if (n >= minInvocations) break;
    if (Date.now() + POLL_MS > deadline) {
      if (n < SAMPLED_SHORTFALL_OK * minInvocations) {
        fail(`gave up waiting: points represent ${n} invocations, expected ${minInvocations}`);
      }
      console.error(`warning: ${n} of ${minInvocations} after ${WAIT_MAX_MS / 1000} s; going on (sampled estimate)`);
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
const points = await pointsWhere(`index1 != '${OVER_BUDGET_INDEX}'`);
if (points.length >= MAX_POINTS) fail(`${points.length} points since ${values.since}: too many to check; use a later --since`);

const { routes, failures } = evaluateGate(points, overBudget);
if (routes.length > 0) console.table(routes);
const gated = routes.filter((r) => r.p99Gated).map((r) => r.route);
const ungated = routes.filter((r) => !r.p99Gated).map((r) => r.route);
console.log(`p99-gated (≥ ${P99_MIN_INVOCATIONS} invocations): ${gated.length > 0 ? gated.join(", ") : "none"}`);
console.log(`10 ms rule only (< ${P99_MIN_INVOCATIONS} invocations): ${ungated.length > 0 ? ungated.join(", ") : "none"}`);

if (failures.length > 0) fail(`CPU budget check failed since ${values.since}:\n  ${failures.join("\n  ")}`);
console.log(
  `CPU budget check passed: ${points.length} points over ${routes.length} routes since ${values.since}, ` +
    `none over ${CPU_LIMIT_MS} ms, every p99-gated route at p99 ≤ ${P99_LINE_MS} ms`,
);
