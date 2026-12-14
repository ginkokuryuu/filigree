// Traces one sync transaction (Task 2.9). Usage (one line):
//
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/trace-tx.ts <txId> [--since <iso>] [--until <iso>] [--dataset <name>]
//
// Prints, oldest first:
// 1. Workers Logs: every log line that names the transaction (the route marks of `ws tx` and `rpc submit`, and
//    every line the Worker and the workspace object write about it, `filigree: <what> (tx <id>)`:
//    apps/worker/src/log.ts `txLog`), then every line and invocation record of the invocations those lines
//    came from (same `requestId`), with their CPU and wall time.
// 2. Analytics Engine: the client-error points (apps/worker/src/routes/client-errors.ts) whose message names it,
//    such as a local outbox write that failed (`local store write failed (outbox, tx <id>): …`).
//
// Both are read through the SQL API (`POST /accounts/{id}/analytics/sql`, a text/plain body): the dataset
// `logs.workersLogs`, and `events.analyticsEngine.<dataset>`. The window defaults to the last 7 days, Workers
// Logs' retention on the Free plan ("Seven days of retention", https://developers.cloudflare.com/observability/pricing/;
// the Workers Logs limits table gives 7 days for every plan; checked 2026-12-14). Reading Workers Logs needs a
// token with **Workers Observability Read**
// (Account > Workers Observability > Read); without it this prints which permission is missing and still
// prints the Analytics Engine part, which needs Account Analytics Read. `--dataset` is the Worker's `METRICS`
// dataset: `filigree_metrics` (the default wrangler.jsonc), `filigree_staging_metrics` on staging.
// Exit: 0 when both parts were read (found or not), 1 when a part could not be read, 2 on a bad argument.
// CLOUDFLARE_API_BASE_URL overrides the API base (as for wrangler).
import { parseArgs } from "node:util";

export const LOGS_PERMISSION = "Workers Observability Read";
const RETENTION_DAYS = 7;
const MAX_LINES = 200;
const MAX_INVOCATION_LINES = 1000;
const MAX_POINTS = 100;
const USAGE = "Usage: node scripts/trace-tx.ts <txId> [--since <iso>] [--until <iso>] [--dataset <name>]";

/** A transaction id is embedded in the SQL (the API takes no parameters), so only these characters pass. */
const TX_ID = /^[A-Za-z0-9:_-]{1,128}$/;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DATASET = /^\w+$/;

export type TraceOptions = {
  txId: string;
  since: Date;
  until: Date;
  dataset: string;
  account: string;
  token: string;
  apiBase: string;
};

type Row = Record<string, unknown>;

/** A query refused or failed: the HTTP status and the first of the body. */
class QueryError extends Error {
  readonly status: number;

  // No parameter properties: Node runs this file by stripping types only.
  constructor(status: number, body: string) {
    super(`HTTP ${status}: ${body.slice(0, 300)}`);
    this.status = status;
  }
}

async function sql(opts: TraceOptions, query: string, fetchImpl: typeof fetch): Promise<Row[]> {
  const res = await fetchImpl(`${opts.apiBase}/accounts/${opts.account}/analytics/sql`, {
    method: "POST",
    headers: { authorization: `Bearer ${opts.token}`, "content-type": "text/plain" },
    body: query,
  });
  const text = await res.text();
  if (!res.ok) throw new QueryError(res.status, text);
  return (JSON.parse(text) as { data?: Row[] }).data ?? [];
}

const iso = (d: Date) => d.toISOString();
const str = (v: unknown) => (v === null || v === undefined ? "" : String(v));
const quote = (s: string) => `'${s}'`;

/** The lines that name the transaction, then the whole invocations they came from. */
async function workersLogs(opts: TraceOptions, fetchImpl: typeof fetch): Promise<string[]> {
  const window = `timestamp >= ${quote(iso(opts.since))} AND timestamp <= ${quote(iso(opts.until))}`;
  const naming = await sql(
    opts,
    `SELECT requestId FROM logs.workersLogs WHERE ${window} AND position(message, ${quote(opts.txId)}) > 0 ORDER BY timestamp LIMIT ${MAX_LINES}`,
    fetchImpl,
  );
  const requestIds = [...new Set(naming.map((r) => str(r.requestId)).filter((id) => REQUEST_ID.test(id)))];
  if (requestIds.length === 0) return [`no log line names ${opts.txId} between ${iso(opts.since)} and ${iso(opts.until)}`];
  const rows = await sql(
    opts,
    `SELECT timestamp, scriptName, requestId, logType, level, cpuTimeMs, wallTimeMs, httpStatus, message
     FROM logs.workersLogs WHERE ${window} AND requestId IN (${requestIds.map(quote).join(", ")})
     ORDER BY timestamp LIMIT ${MAX_INVOCATION_LINES}`,
    fetchImpl,
  );
  const out = [`${requestIds.length} invocation(s) name ${opts.txId}:`];
  for (const r of rows) {
    const timing = r.cpuTimeMs === null || r.cpuTimeMs === undefined || str(r.logType) !== "invocation" ? "" : ` cpu ${str(r.cpuTimeMs)} ms, wall ${str(r.wallTimeMs)} ms, status ${str(r.httpStatus)}`;
    out.push(`${str(r.timestamp)}  ${str(r.scriptName)}  ${str(r.requestId)}  ${str(r.level) || str(r.logType)}${timing}  ${str(r.message)}`);
  }
  if (rows.length >= MAX_INVOCATION_LINES) out.push(`(stopped at ${MAX_INVOCATION_LINES} lines)`);
  return out;
}

/** The client-error points whose message names the transaction. */
async function clientErrors(opts: TraceOptions, fetchImpl: typeof fetch): Promise<string[]> {
  const rows = await sql(
    opts,
    `SELECT timestamp, blob2 AS route, blob3 AS release, blob4 AS message FROM events.analyticsEngine.${opts.dataset}
     WHERE blob1 = 'client-error' AND position(blob4, ${quote(opts.txId)}) > 0
       AND timestamp >= ${quote(iso(opts.since))} AND timestamp <= ${quote(iso(opts.until))}
     ORDER BY timestamp LIMIT ${MAX_POINTS}`,
    fetchImpl,
  );
  if (rows.length === 0) return [`no client error names ${opts.txId} in ${opts.dataset}`];
  return rows.map((r) => `${str(r.timestamp)}  ${str(r.route)}  release ${str(r.release)}  ${str(r.message)}`);
}

/** Why a part could not be read, naming the permission when the token lacks it. */
function describeFailure(part: "logs" | "metrics", e: unknown): string {
  if (e instanceof QueryError && (e.status === 401 || e.status === 403)) {
    return part === "logs"
      ? `cannot read Workers Logs: the API token lacks the ${LOGS_PERMISSION} permission (Account > Workers Observability > Read). Add it to the token to see this transaction's log lines.`
      : "cannot read Analytics Engine: the API token lacks the Account Analytics Read permission.";
  }
  return `cannot read ${part === "logs" ? "Workers Logs" : "Analytics Engine"}: ${e instanceof Error ? e.message : String(e)}`;
}

/** The whole trace as printable lines, and whether both parts were read. */
export async function traceTx(opts: TraceOptions, fetchImpl: typeof fetch = fetch): Promise<{ lines: string[]; ok: boolean }> {
  const lines: string[] = [];
  let ok = true;
  lines.push(`== Workers Logs: ${opts.txId}`);
  try {
    lines.push(...(await workersLogs(opts, fetchImpl)));
  } catch (e) {
    ok = false;
    lines.push(describeFailure("logs", e));
  }
  lines.push(`== Client errors (Analytics Engine, ${opts.dataset})`);
  try {
    lines.push(...(await clientErrors(opts, fetchImpl)));
  } catch (e) {
    ok = false;
    lines.push(describeFailure("metrics", e));
  }
  return { lines, ok };
}

/** The options from the command line and the environment, or the reason they are bad (exit 2). */
export function parseOptions(argv: string[], env: NodeJS.ProcessEnv, now = Date.now()): TraceOptions | string {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { since: { type: "string" }, until: { type: "string" }, dataset: { type: "string", default: "filigree_metrics" } },
    });
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  const { values, positionals } = parsed;
  const txId = positionals[0];
  if (positionals.length !== 1 || txId === undefined) return "give exactly one transaction id";
  if (!TX_ID.test(txId)) return `"${txId}" is not a transaction id (letters, digits, ":", "_" and "-", at most 128)`;
  const until = new Date(values.until === undefined ? now : Date.parse(values.until));
  const since = new Date(values.since === undefined ? until.getTime() - RETENTION_DAYS * 86_400_000 : Date.parse(values.since));
  if (Number.isNaN(since.getTime()) || Number.isNaN(until.getTime())) return "--since and --until must be ISO timestamps";
  if (since >= until) return "--since must be before --until";
  const dataset = values.dataset!;
  if (!DATASET.test(dataset)) return `bad dataset name "${dataset}"`;
  const token = env.CLOUDFLARE_API_TOKEN;
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  if (!token || !account) return "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set";
  return { txId, since, until, dataset, account, token, apiBase: env.CLOUDFLARE_API_BASE_URL ?? "https://api.cloudflare.com/client/v4" };
}

if (import.meta.main) {
  const opts = parseOptions(process.argv.slice(2), process.env);
  if (typeof opts === "string") {
    console.error(`${opts}\n${USAGE}`);
    process.exit(2);
  }
  const { lines, ok } = await traceTx(opts);
  for (const line of lines) console.log(line);
  process.exit(ok ? 0 : 1);
}
