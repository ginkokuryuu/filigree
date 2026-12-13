// The CPU budget gate (Task 1.9), run by CI deploy-staging after scripts/load-staging.ts:
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso> [--min-invocations <n>]
// Reads the staging Tail Worker's points (apps/worker/src/tail/trace.ts) through the Analytics Engine SQL API
// and exits 1 if, for invocations at or after `--since`:
//   - any invocation is over the 10 ms limit (an `over-budget` point; these are written separately so that
//     Analytics Engine's sampling keeps them), or
//   - any route's p99 CPU, nearest-rank over the sampled points weighted by `_sample_interval`, is above the
//     7 ms design line (p99 ≤ 7 leaves up to 1 % of invocations above 7 by design, so the gate is on p99), or
//   - there are no points at all.
// `--since` is compared with each invocation's own time (double3), not the point's write time, so warm-ups
// sent before it stay out even when their points are written after it. Points take a while to become
// queryable: with `--min-invocations` the check first waits (up to 5 minutes) until the points represent at
// least that many invocations, then 30 s more for stragglers.
// The token needs Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
import { parseArgs } from "node:util";

const CPU_LIMIT_MS = 10;
const P99_LINE_MS = 7;
const OVER_BUDGET_INDEX = "over-budget";
const MAX_POINTS = 10_000;
const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
const SETTLE_MS = 30_000;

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
    console.error(`points represent ${n} of at least ${minInvocations} invocations`);
    if (n >= minInvocations) break;
    if (Date.now() + POLL_MS > deadline) fail(`gave up waiting: points represent ${n} invocations, expected at least ${minInvocations}`);
    await sleep(POLL_MS);
  }
  await sleep(SETTLE_MS);
}

type Point = { route: string; outcome: string; txId: string; cpu: number; wall: number; at: number; weight: number };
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
if (points.length === 0) fail(`no points since ${values.since}: is the Tail Worker attached and writing?`);

/** Nearest-rank percentile of `xs` where each value stands for `weight` invocations. */
function weightedPercentile(xs: readonly Point[], q: number): number {
  const sorted = [...xs].sort((a, b) => a.cpu - b.cpu);
  const total = sorted.reduce((sum, p) => sum + p.weight, 0);
  const rank = Math.ceil(q * total);
  let seen = 0;
  for (const p of sorted) {
    seen += p.weight;
    if (seen >= rank) return p.cpu;
  }
  return sorted[sorted.length - 1]!.cpu;
}

const byRoute = new Map<string, Point[]>();
for (const p of points) byRoute.set(p.route, [...(byRoute.get(p.route) ?? []), p]);

const failures: string[] = [];
const rows = [...byRoute.entries()]
  .sort(([a], [b]) => a.localeCompare(b))
  .map(([route, ps]) => {
    const p99 = weightedPercentile(ps, 0.99);
    if (p99 > P99_LINE_MS) failures.push(`${route}: p99 ${p99} ms is above ${P99_LINE_MS} ms`);
    return {
      route,
      invocations: ps.reduce((sum, p) => sum + p.weight, 0),
      points: ps.length,
      p50: weightedPercentile(ps, 0.5),
      p99,
      max: Math.max(...ps.map((p) => p.cpu)),
    };
  });
console.table(rows);

for (const p of overBudget) {
  failures.push(
    `over budget: ${p.route} ${p.cpu} ms CPU (limit ${CPU_LIMIT_MS}), ${p.wall} ms wall, outcome ${p.outcome}` +
      `${p.txId ? `, tx ${p.txId}` : ""}, at ${new Date(p.at).toISOString()}`,
  );
}

if (failures.length > 0) fail(`CPU budget check failed since ${values.since}:\n  ${failures.join("\n  ")}`);
console.log(`CPU budget check passed: ${points.length} points over ${rows.length} routes since ${values.since}, none over ${CPU_LIMIT_MS} ms, every p99 ≤ ${P99_LINE_MS} ms`);
