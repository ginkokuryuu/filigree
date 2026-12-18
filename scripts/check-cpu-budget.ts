// The CPU budget gate (Task 1.9; on Workers Logs since Task 2.10), run by CI deploy-staging after
// scripts/load-staging.ts. Usage (one line):
//
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso> --until <iso> --worker-invocations <n> --object-invocations <n> [--route-counts <json>] [--script <name>]
//
// Reads every invocation of the Worker script (default `filigree-staging`) and of its Durable Objects from `--since`
// to `--until` in Workers Logs (workers-logs.ts), joins each to its route mark (apps/worker/src/route-mark.ts) and
// exits 1 when the rules in cpu-gate.ts fail: an `exceededCpu` outcome anywhere (the tripwire); a warm invocation at
// 20 ms or more; more than 1 % of the window's warm invocations at 10 ms or more; more than 1 % of a 100+ invocation
// route's invocations warm at 7 ms or more (up to 5 first calls per route left out); a cold one at 50 ms or more;
// no rows, a row without CPU or outcome, a sampled row, more than 5 % of calls without a route mark, or a route
// `--route-counts` lists with fewer marked invocations than the load sent. `POST /mcp` is held to the tripwire only and
// printed on its own line (decision 0008).
//
// `--since` and `--until` are load-staging.ts's window; `--route-counts` its `routeCounts`. The runner's clock can
// differ from Cloudflare's, so the window is widened by `SKEW_MS` on each side, then to whole seconds;
// load-staging.ts keeps 5 s quiet before `--since`, so the widened window takes in no warm-up. Rows take a minute or
// two to become queryable: the check first waits, up to 5 minutes, polling every 15 s, until the invocation rows
// stand for at least the Worker and object invocations the load made (`--worker-invocations`,
// `--object-invocations`; cpu-gate.ts `waitDecision`), then 30 s more for late rows, and fails at the deadline
// otherwise. Other traffic to the script in the window is judged too: keep staging quiet during a run.
//
// The token needs Workers Observability Read and Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API
// base (as for wrangler). A bad argument exits 2 with the usage.
import { parseArgs } from "node:util";
import {
  COLD_CAP_MS,
  FIRST_EXCLUDED_MAX,
  evaluateGate,
  joinMarks,
  LIMIT_MS,
  LINE_MS,
  markFromRow,
  MCP_ROUTE,
  OVER_LIMIT_SHARE,
  P99_MIN_INVOCATIONS,
  UNMARKED_MAX_SHARE,
  parseRouteCounts,
  waitDecision,
  WARM_CAP_MS,
  type MarkRow,
  type Poll,
} from "./cpu-gate.ts";
import { credentialsFromEnv, EVENT_COLUMNS, eventFromRow, fetchRange, isScriptName, MAX_ROWS, sqlClient, str, type LogEvent } from "./workers-logs.ts";

const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
/** After the counts are reached, a last wait for rows still on their way (other traffic's, or late ones). */
const SETTLE_MS = 30_000;
/** How far the runner's clock may be from Cloudflare's; less than load-staging.ts's 5 s quiet gap. */
const SKEW_MS = 3_000;
const USAGE =
  "Usage: node scripts/check-cpu-budget.ts --since <iso> --until <iso> --worker-invocations <n> --object-invocations <n> [--route-counts <json>] [--script <name>]";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** A bad argument: exits 2 with the usage, never as a pass. */
function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

let values: { since?: string; until?: string; "worker-invocations"?: string; "object-invocations"?: string; "route-counts"?: string; script?: string };
try {
  ({ values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      "worker-invocations": { type: "string" },
      "object-invocations": { type: "string" },
      "route-counts": { type: "string" },
      script: { type: "string", default: "filigree-staging" },
    },
  }));
} catch (e) {
  usage(e instanceof Error ? e.message : String(e));
}

const sinceMs = values.since === undefined ? NaN : Date.parse(values.since);
const untilMs = values.until === undefined ? NaN : Date.parse(values.until);
if (!Number.isFinite(sinceMs)) usage("--since must be an ISO timestamp");
if (!Number.isFinite(untilMs) || untilMs <= sinceMs) usage("--until must be an ISO timestamp after --since");
const count = (name: "worker-invocations" | "object-invocations"): number => {
  const n = Number(values[name]);
  if (values[name] === undefined || !Number.isInteger(n) || n < 0) usage(`--${name} must be a non-negative integer`);
  return n;
};
const expected = { worker: count("worker-invocations"), object: count("object-invocations") };
if (expected.worker === 0) usage("--worker-invocations must be at least 1: the gate never passes on no load");
let routeCounts = new Map<string, number>();
if (values["route-counts"] !== undefined) {
  try {
    routeCounts = parseRouteCounts(values["route-counts"]);
  } catch (e) {
    usage(e instanceof Error ? e.message : String(e));
  }
}
const script = values.script!;
if (!isScriptName(script)) usage(`bad script name "${script}"`);
const credentials = credentialsFromEnv(process.env);
if (credentials === null) fail("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set");
const client = sqlClient(credentials);

// The window, widened for clock skew, then to whole seconds. Every value in the statements is a checked name or a
// timestamp rebuilt by toISOString(); nothing typed reaches them as is.
const fromMs = Math.floor((sinceMs - SKEW_MS) / 1000) * 1000;
const toMs = Math.ceil((untilMs + SKEW_MS) / 1000) * 1000;
const windowText = `${new Date(fromMs).toISOString()} to ${new Date(toMs).toISOString()}`;
const inWindow = (since: string, until: string) => `scriptName = '${script}' AND timestamp >= ${since} AND timestamp < ${until}`;

async function read(statement: (since: string, until: string) => string): Promise<Record<string, unknown>[]> {
  try {
    return await fetchRange(client, statement, fromMs, toMs);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }
}

/** The invocation rows' count per source, the invocations they stand for, and the route-mark row count. */
async function poll(): Promise<Poll> {
  const [rows, markRows] = await Promise.all([
    read(
      (since, until) =>
        `SELECT attributes['$workers.executionModel'] AS model, sampleInterval FROM logs.workersLogs WHERE ${inWindow(since, until)} AND logType = 'cf-worker-event' LIMIT ${MAX_ROWS}`,
    ),
    read(
      (since, until) =>
        `SELECT requestId FROM logs.workersLogs WHERE ${inWindow(since, until)} AND logType != 'cf-worker-event' AND message LIKE 'filigree.route %' LIMIT ${MAX_ROWS}`,
    ),
  ]);
  const now: Poll = { worker: { represented: 0, rows: 0 }, object: { represented: 0, rows: 0 }, marks: markRows.length };
  for (const row of rows) {
    const d = str(row.model) === "durableObject" ? now.object : now.worker;
    d.rows++;
    // A row without an interval counts as one here; the rules fail it (cpu-gate.ts).
    const weight = Number(row.sampleInterval);
    d.represented += Number.isFinite(weight) && weight > 0 ? weight : 1;
  }
  return now;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const deadline = Date.now() + WAIT_MAX_MS;
const history: Poll[] = [];
for (;;) {
  const now = await poll();
  history.push(now);
  console.error(
    `rows so far: ${now.worker.rows} Worker rows stand for ${now.worker.represented} of ${expected.worker} invocations, ` +
      `${now.object.rows} object rows for ${now.object.represented} of ${expected.object}, ${now.marks ?? 0} route marks`,
  );
  const decision = waitDecision(history, expected, Date.now() + POLL_MS > deadline);
  if (decision.action === "fail") fail(decision.reason);
  if (decision.action === "done") {
    console.error(`done waiting: ${decision.reason}`);
    break;
  }
  await sleep(POLL_MS);
}
await sleep(SETTLE_MS);

const eventRows = await read(
  (since, until) => `SELECT ${EVENT_COLUMNS} FROM logs.workersLogs WHERE ${inWindow(since, until)} AND logType = 'cf-worker-event' ORDER BY timestamp LIMIT ${MAX_ROWS}`,
);
const markRows = await read(
  (since, until) =>
    `SELECT timestamp, requestId, attributes['$workers.executionModel'] AS model, message FROM logs.workersLogs WHERE ${inWindow(since, until)} AND logType != 'cf-worker-event' AND message LIKE 'filigree.route %' ORDER BY timestamp LIMIT ${MAX_ROWS}`,
);
const events: LogEvent[] = eventRows.map(eventFromRow);
const marks = markRows.map(markFromRow).filter((m): m is MarkRow => m !== null);
const { invocations, orphanMarks } = joinMarks(events, marks);
const { routes, mcp, warm, unmarked, failures } = evaluateGate(invocations, { expectObjects: expected.object > 0, routeCounts });

const percent = (share: number) => `${Math.round(share * 10_000) / 100} %`;
const blank = (v: number | null) => (v === null ? "" : v);
console.log(`CPU per invocation of ${script}, ${windowText} (Workers Logs; CPU in whole ms, floored; route and cold/warm from the route marks):`);
console.table(
  routes.map((r) => ({
    route: r.route,
    source: r.source,
    n: r.n,
    cold: r.cold,
    p50: blank(r.p50Ms),
    p99: blank(r.p99Ms),
    "max warm": blank(r.maxWarmMs),
    "max cold": blank(r.maxColdMs),
    unmarked: r.unmarked,
    "first (not in 7 ms)": r.firstCalls,
    [`judged ≥ ${LINE_MS}`]: `${r.over7} of ${r.lineN}`,
    [`warm ≥ ${LIMIT_MS}`]: r.over10,
    [`${LINE_MS} ms rule`]: r.route === MCP_ROUTE ? "exempt" : r.allFirst ? "yes, all first: suspicious" : r.lineGated ? "yes" : "",
    "not ok": r.outcomes,
  })),
);
const maxWarm = Math.max(0, ...routes.filter((r) => r.route !== MCP_ROUTE).map((r) => r.maxWarmMs ?? 0));
console.log(
  `Warm at ${LIMIT_MS} ms or more: ${warm.overLimit} of ${warm.invocations} invocations (${percent(warm.share)}; at most ${percent(OVER_LIMIT_SHARE)} allowed); ` +
    `max warm ${maxWarm} ms (cap ${WARM_CAP_MS} ms); ${MCP_ROUTE} left out.`,
);
console.log(
  `${MCP_ROUTE} (decision 0008: held only to the exceededCpu tripwire): ${mcp.n} calls, p50 ${mcp.p50Ms ?? "-"} ms, p90 ${mcp.p90Ms ?? "-"} ms, ` +
    `max ${mcp.maxMs ?? "-"} ms, ${mcp.over10} at ${LIMIT_MS} ms or more.`,
);
console.log(
  `${events.length} invocations (${invocations.filter((i) => i.source === "worker").length} Worker, ${invocations.filter((i) => i.source === "object").length} object), ` +
    `${unmarked} without a route mark (held as warm, judged by every rule but the per-route one; at most ${percent(UNMARKED_MAX_SHARE)} allowed), ` +
    `${orphanMarks.length} marks without an invocation row. ` +
    `The ${LINE_MS} ms rule judges marked calls, less up to ${FIRST_EXCLUDED_MAX} first calls per route, on routes with ${P99_MIN_INVOCATIONS}+ marked calls` +
    `${routeCounts.size > 0 ? ` and the load's ${routeCounts.size} listed routes` : ""}.`,
);
const firsts = invocations.filter((i) => i.first).length;
console.log(
  firsts > 0
    ? `${firsts} first calls flagged by the route marks; up to ${FIRST_EXCLUDED_MAX} per route left out of the ${LINE_MS} ms rule only (Workers Logs has no isolate id to count isolates by).`
    : `No first calls flagged (marks from a deploy before the flag): the ${LINE_MS} ms rule judges every call, the fail-closed side.`,
);

if (failures.length > 0) fail(`CPU budget check failed, ${windowText}:\n  ${failures.join("\n  ")}`);
console.log(
  `CPU budget check passed: ${events.length} invocations, no exceededCpu, ${percent(warm.share)} of warm invocations at ${LIMIT_MS} ms or more ` +
    `(at most ${percent(OVER_LIMIT_SHARE)}), none at ${WARM_CAP_MS} ms or more, every route of ${P99_MIN_INVOCATIONS}+ within its ${LINE_MS} ms line, ` +
    `no cold one at ${COLD_CAP_MS} ms or more`,
);
