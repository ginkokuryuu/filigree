// The CPU budget gate (Task 1.9; interim source since 2026-12-14), run by CI deploy-staging after
// scripts/load-staging.ts. Usage (one line):
//
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/check-cpu-budget.ts --since <iso> --until <iso> --worker-invocations <n> --object-invocations <n> [--script <name>]
//
// Reads the invocations of the Worker script (default `filigree-staging`) and of its Durable Objects from
// `--since` to `--until` through the account's SQL API (`POST /accounts/{id}/analytics/sql`, a text/plain body):
// `events.workersInvocations` and `events.durableObjectsInvocations`, `cpuTimeUs` in µs. It exits 1 when the
// rules in cpu-gate.ts fail: a warm invocation over 20 ms; more than 1 % of the window's warm invocations over
// 10 ms (counted by sample interval; rare garbage-collection spikes pass, plan Task 2.11); a cold Worker invocation
// (`startupCpuTimeUs > 0`) over 50 ms; an invocation whose status says it exceeded a limit; or no rows. Object rows
// have no startup column, so every object row is held to the warm rules. The per-route rule (at most 1 % of a
// route's invocations over 7 ms) is skipped: these datasets carry no route. Task 2.10 brings it back on Workers Logs.
//
// Both datasets are sampled: a stored row stands for `sampleInterval` invocations, and some invocations have no
// row of their own (cpu-gate.ts, "Sampling"). The rules judge every stored row; the table says how many rows
// stood for how many invocations.
//
// `--since` and `--until` are load-staging.ts's window. The datasets' `timestamp` is Cloudflare's clock, in whole
// seconds, and the runner's clock can differ from it (a request sent at 01:28:57.012 by a laptop's clock had
// 01:28:56), so the window is widened by `SKEW_MS` on each side, then to whole seconds. load-staging.ts keeps
// 5 s quiet before `--since`, so the widened window takes in no warm-up. Rows take a minute or two to become
// queryable: the check first waits, up to 5 minutes, polling every 15 s, until each dataset's rows stand for at
// least the invocations the load made (`--worker-invocations`, `--object-invocations`). The sampled estimate can
// stay a little below that count for good, so a sampled dataset (rows stand for more invocations than there are
// rows) is also settled once its stored row count has not grown over two consecutive polls and the rows stand for
// at least 90 % of the load. It fails at the deadline otherwise (rows still growing, under 90 %, or an exact count
// that never arrived). Other
// traffic to the script in the window is judged too: keep staging quiet during a run.
//
// The token needs Account Analytics Read. CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
// A bad argument exits 2 with the usage.
import { parseArgs } from "node:util";
import { COLD_CAP_US, evaluateGate, invocationFromRow, OVER_LIMIT_SHARE, WARM_CAP_US, WARM_LIMIT_US, waitDecision, type DatasetCount, type Invocation, type Poll, type Source } from "./cpu-gate.ts";

/** The SQL API's largest page. */
const MAX_ROWS = 10_000;
const POLL_MS = 15_000;
const WAIT_MAX_MS = 5 * 60_000;
/** After the counts are reached, a last wait for rows still on their way (other traffic's, or late ones). */
const SETTLE_MS = 30_000;
/** How far the runner's clock may be from Cloudflare's; less than load-staging.ts's 5 s quiet gap. */
const SKEW_MS = 3_000;
const DATASET: Record<Source, string> = { worker: "events.workersInvocations", object: "events.durableObjectsInvocations" };
const USAGE =
  "Usage: node scripts/check-cpu-budget.ts --since <iso> --until <iso> --worker-invocations <n> --object-invocations <n> [--script <name>]";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

/** A bad argument: exits 2 with the usage, never as a pass. */
function usage(message: string): never {
  console.error(`${message}\n${USAGE}`);
  process.exit(2);
}

let values: { since?: string; until?: string; "worker-invocations"?: string; "object-invocations"?: string; script?: string };
try {
  ({ values } = parseArgs({
    options: {
      since: { type: "string" },
      until: { type: "string" },
      "worker-invocations": { type: "string" },
      "object-invocations": { type: "string" },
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
const script = values.script!;
if (!/^[\w-]+$/.test(script)) usage(`bad script name "${script}"`);
const token = process.env.CLOUDFLARE_API_TOKEN;
const account = process.env.CLOUDFLARE_ACCOUNT_ID;
if (!token || !account) fail("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set");
const apiBase = process.env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4";

// Every value in these statements is a checked name or a timestamp rebuilt by toISOString(); nothing typed
// reaches them as is. The window is widened for clock skew, then to whole seconds, the datasets' resolution.
const since = new Date(Math.floor((sinceMs - SKEW_MS) / 1000) * 1000).toISOString();
const until = new Date(Math.ceil((untilMs + SKEW_MS) / 1000) * 1000).toISOString();
const where = `scriptName = '${script}' AND timestamp >= '${since}' AND timestamp < '${until}'`;

async function query<T>(sql: string): Promise<T[]> {
  const res = await fetch(`${apiBase}/accounts/${account}/analytics/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "text/plain" },
    body: sql,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) fail(`SQL API: HTTP ${res.status}: ${text.slice(0, 500)}`);
  return (JSON.parse(text) as { data: T[] }).data;
}

/**
 * One dataset's rows in the window: how many are stored, and the invocations they stand for (the sum of their
 * `sampleInterval`, which is what `count()` returns on these sampled datasets). The SQL API has no raw row count
 * (`count(*)` is weighted too), so the intervals are read and counted here; the page limit is checked as for the
 * rows themselves.
 */
const counts = async (source: Source): Promise<DatasetCount> => {
  const rows = await query<{ sampleInterval: number | string }>(`SELECT sampleInterval FROM ${DATASET[source]} WHERE ${where} LIMIT ${MAX_ROWS}`);
  if (rows.length >= MAX_ROWS) fail(`${MAX_ROWS} or more ${source} rows from ${since} to ${until}: too many to check; is the window right?`);
  return { represented: rows.reduce((sum, r) => sum + Number(r.sampleInterval ?? 1), 0), rows: rows.length };
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const deadline = Date.now() + WAIT_MAX_MS;
const history: Poll[] = [];
for (;;) {
  const now: Poll = { worker: await counts("worker"), object: await counts("object") };
  history.push(now);
  console.error(
    `rows so far: ${now.worker.rows} Worker rows stand for ${now.worker.represented} of ${expected.worker} invocations, ` +
      `${now.object.rows} object rows for ${now.object.represented} of ${expected.object}`,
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

async function invocations(source: Source): Promise<Invocation[]> {
  const columns = `timestamp, invocationType, status, cpuTimeUs, sampleInterval${source === "worker" ? ", startupCpuTimeUs" : ""}`;
  const rows = await query<Record<string, unknown>>(`SELECT ${columns} FROM ${DATASET[source]} WHERE ${where} ORDER BY timestamp LIMIT ${MAX_ROWS}`);
  if (rows.length >= MAX_ROWS) fail(`${MAX_ROWS} or more ${source} rows from ${since} to ${until}: too many to check; is the window right?`);
  return rows.map((row) => invocationFromRow(source, row));
}

const worker = await invocations("worker");
const object = await invocations("object");
const { summary, warm, failures } = evaluateGate(worker, object, expected.object > 0);
const percent = (share: number) => `${Math.round(share * 10_000) / 100} %`;
console.log(
  `CPU per invocation of ${script}, ${since} to ${until} (ms; percentiles and the over-10 ms counts weigh each row by its sample interval):`,
);
console.table(
  summary.map((s) => ({
    source: s.source,
    type: s.type,
    rows: s.rows,
    invocations: s.invocations,
    "cold rows": s.cold,
    p50: s.p50Ms,
    p99: s.p99Ms,
    "max warm": s.maxWarmMs ?? "",
    "max cold": s.maxColdMs ?? "",
    "warm > 10 ms": s.over10,
    "share > 10 ms": percent(s.over10Share),
  })),
);
const maxWarm = Math.max(0, ...summary.map((s) => s.maxWarmMs ?? 0));
console.log(
  `Warm over ${WARM_LIMIT_US / 1000} ms: ${warm.overLimit} of ${warm.invocations} invocations (${percent(warm.share)}; at most ` +
    `${percent(OVER_LIMIT_SHARE)} allowed); max warm ${maxWarm} ms (cap ${WARM_CAP_US / 1000} ms).`,
);
const total = (list: Invocation[]) => list.reduce((sum, i) => sum + i.weight, 0);
console.log(
  `Sampled: ${worker.length} Worker rows stand for ${total(worker)} invocations, ${object.length} object rows for ${total(object)}. ` +
    "The rules judge every row; an invocation without a row of its own is not judged (Task 2.10's source sees all).",
);
console.log("Per-route rule (at most 1 % of a route's invocations over 7 ms): skipped, these datasets carry no route (Task 2.10).");
console.log("Object rows have no cold flag: every object row is held to the warm rules.");

if (failures.length > 0) fail(`CPU budget check failed from ${since} to ${until}:\n  ${failures.join("\n  ")}`);
console.log(
  `CPU budget check passed: ${worker.length} Worker and ${object.length} object rows, ${percent(warm.share)} of warm invocations ` +
    `over ${WARM_LIMIT_US / 1000} ms (at most ${percent(OVER_LIMIT_SHARE)}), none over ${WARM_CAP_US / 1000} ms, ` +
    `no cold one over ${COLD_CAP_US / 1000} ms, none over a limit`,
);
