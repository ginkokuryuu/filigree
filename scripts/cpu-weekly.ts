// The weekly CPU watch (user request 2026-12-15, decision 0008), run by .github/workflows/cpu-weekly.yml every
// Monday and by hand. Usage:
//
//   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> node scripts/cpu-weekly.ts [--script <name>]...
//
// Reads the last 7 days of Workers Logs (workers-logs.ts; Workers Logs keeps 7 days on the Free plan) for each
// Worker script (default `filigree-staging`; `--script` is repeatable) and prints a Markdown report: per route
// (the request path with ids as `:id`, or the object class and RPC method; no route marks, which only staging
// writes), the calls, p50, p90 and max CPU (whole ms, floored), the calls at 10 ms or more, and the outcomes other
// than `ok`; routes with fewer than `FOLD_BELOW` calls (bot probes, one-off paths) on one "other routes" row; `POST
// /mcp` on a line of its own (decision 0008: held only to the exceededCpu tripwire). Route labels come from request
// paths on a public host, so `|` and backticks in them are escaped before they reach the table.
//
// Exit 1 when any invocation's outcome says Cloudflare stopped it at a limit (`exceededCpu`, and `exceededMemory`
// and the like); and, failing closed (fix round 1), when a row has no outcome or no readable CPU, when a row stands
// for more than one invocation (`sampleInterval` ≠ 1: a sampled-away row could be the `exceededCpu` one), when a
// script has no invocations at all in the 7 days (the query, the token or observability is broken), or when the API
// cannot be read. 0 otherwise: `canceled` and disconnected sockets are normal. A bad argument exits 2. The token
// needs Workers Observability Read and Account Analytics Read.
import { parseArgs } from "node:util";
import { LIMIT_MS, MCP_ROUTE, outcomeLabel } from "./cpu-gate.ts";
import {
  credentialsFromEnv,
  EVENT_COLUMNS,
  eventFromRow,
  fetchRange,
  hasOutcome,
  isLimitOutcome,
  isScriptName,
  MAX_ROWS,
  maxOf,
  percentile,
  readableCpu,
  sqlClient,
  type LogEvent,
  type SqlClient,
} from "./workers-logs.ts";

const DAY_MS = 86_400_000;
const DAYS = 7;
/** Routes with fewer calls than this in the week share one "other routes" row. */
export const FOLD_BELOW = 3;
const USAGE = "Usage: node scripts/cpu-weekly.ts [--script <name>]...";

export type WeeklyArgs = { scripts: string[] } | { error: string };

/** `--script`, repeatable, default `filigree-staging`; each a plain script name. */
export function parseWeeklyArgs(argv: string[]): WeeklyArgs {
  let scripts: string[];
  try {
    const { values } = parseArgs({ args: argv, options: { script: { type: "string", multiple: true } } });
    scripts = values.script ?? ["filigree-staging"];
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
  const bad = scripts.find((s) => !isScriptName(s));
  return bad === undefined ? { scripts } : { error: `bad script name "${bad}"` };
}

/** A label as Markdown table code: `|` escaped, backticks replaced (a code span cannot hold them safely). */
export const mdCode = (text: string): string => `\`${text.replaceAll("`", "'").replaceAll("|", "\\|")}\``;

type RouteWeek = { route: string; calls: number; p50: number | null; p90: number | null; max: number | null; over10: number; notOk: string };

function summarise(route: string, list: readonly LogEvent[]): RouteWeek {
  const cpus = list.map((e) => e.cpuMs).filter(readableCpu);
  const outcomes = new Map<string, number>();
  for (const e of list) if (e.outcome !== "ok") outcomes.set(outcomeLabel(e.outcome), (outcomes.get(outcomeLabel(e.outcome)) ?? 0) + 1);
  return {
    route,
    calls: list.length,
    p50: cpus.length === 0 ? null : percentile(cpus, 0.5),
    p90: cpus.length === 0 ? null : percentile(cpus, 0.9),
    max: maxOf(cpus),
    over10: cpus.filter((c) => c >= LIMIT_MS).length,
    notOk: [...outcomes].map(([o, n]) => `${mdCell(o)} × ${n}`).join(", "),
  };
}

/** Plain text for a table cell: `|` escaped. */
const mdCell = (text: string): string => text.replaceAll("|", "\\|");
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const cell = (v: number | null) => (v === null ? "-" : String(v));
const row = (label: string, r: RouteWeek) => `| ${label} | ${r.calls} | ${cell(r.p50)} | ${cell(r.p90)} | ${cell(r.max)} | ${r.over10} | ${r.notOk} |`;

/** One script's section of the report, and why it fails (empty when it does not). */
function scriptSection(script: string, sinceMs: number, untilMs: number, events: readonly LogEvent[]): { lines: string[]; problems: string[] } {
  const problems: string[] = [];
  const lines = [`${mdCode(script)}, ${new Date(sinceMs).toISOString()} to ${new Date(untilMs).toISOString()}: ${plural(events.length, "invocation")}. CPU in whole ms (floored).`, ""];
  if (events.length === 0) {
    const why = "no invocations in Workers Logs in the last 7 days: is the script name right, is observability on, can the token read Workers Logs?";
    lines.push(`**${why}**`);
    problems.push(`${script}: ${why}`);
  }
  const byRoute = new Map<string, LogEvent[]>();
  for (const e of events) {
    const list = byRoute.get(e.label);
    if (list) list.push(e);
    else byRoute.set(e.label, [e]);
  }
  const routes = [...byRoute].sort(([a], [b]) => a.localeCompare(b));
  const table = routes.filter(([route, list]) => route !== MCP_ROUTE && list.length >= FOLD_BELOW).map(([route, list]) => summarise(route, list));
  const folded = routes.filter(([route, list]) => route !== MCP_ROUTE && list.length < FOLD_BELOW);
  if (table.length > 0 || folded.length > 0) {
    lines.push(`| Route | Calls | p50 | p90 | Max | ≥ ${LIMIT_MS} ms | Not ok |`, "|---|---:|---:|---:|---:|---:|---|");
    for (const r of table) lines.push(row(mdCode(r.route), r));
    if (folded.length > 0) {
      lines.push(row(`other routes (${folded.length}, under ${FOLD_BELOW} calls each)`, summarise("", folded.flatMap(([, list]) => list))));
    }
  }
  const mcpList = byRoute.get(MCP_ROUTE);
  if (mcpList !== undefined) {
    const mcp = summarise(MCP_ROUTE, mcpList);
    lines.push(
      "",
      `${mdCode(MCP_ROUTE)} (decision 0008: held only to the exceededCpu tripwire): ${plural(mcp.calls, "call")}, p50 ${cell(mcp.p50)} ms, p90 ${cell(mcp.p90)} ms, ` +
        `max ${cell(mcp.max)} ms, ${mcp.over10} at ${LIMIT_MS} ms or more.${mcp.notOk ? ` Not ok: ${mcp.notOk}.` : ""}`,
    );
  }
  const unreadable = events.filter((e) => !readableCpu(e.cpuMs)).length;
  const noOutcome = events.filter((e) => !hasOutcome(e.outcome)).length;
  const sampled = events.filter((e) => e.sampleInterval !== 1).length;
  if (unreadable > 0) problems.push(`${script}: ${plural(unreadable, "invocation")} without a readable CPU value`);
  if (noOutcome > 0) problems.push(`${script}: ${plural(noOutcome, "invocation")} without an outcome (the exceededCpu tripwire cannot see them)`);
  if (sampled > 0) problems.push(`${script}: ${plural(sampled, "row")} standing for more than one invocation (sampled: a missing row could be an exceededCpu one)`);
  const limitedByRoute = new Map<string, number>();
  for (const e of events) if (isLimitOutcome(e.outcome)) limitedByRoute.set(e.label, (limitedByRoute.get(e.label) ?? 0) + 1);
  const limited = [...limitedByRoute.values()].reduce((a, b) => a + b, 0);
  if (limited > 0) {
    const byRouteText = [...limitedByRoute]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([route, n]) => `${mdCode(route)} × ${n}`)
      .join(", ");
    lines.push("", `**exceededCpu: ${limited}** (${byRouteText}).`);
    problems.push(`${script}: ${plural(limited, "invocation")} stopped at a limit`);
  } else {
    lines.push("", "exceededCpu: none.");
  }
  return { lines, problems };
}

/**
 * The report for `scripts` over the 7 days before `nowMs`, read one day at a time (a busy day is split further,
 * `fetchRange`). `exitCode` is 1 when any script hit a limit or failed closed (see the header). Throws when the API
 * cannot be read.
 */
export async function runWeekly(options: { client: SqlClient; scripts: readonly string[]; nowMs: number }): Promise<{ text: string; exitCode: 0 | 1 }> {
  const { client, scripts, nowMs } = options;
  const sinceMs = nowMs - DAYS * DAY_MS;
  const lines = ["## CPU per route, last 7 days (Workers Logs)", ""];
  const problems: string[] = [];
  for (const script of scripts) {
    if (!isScriptName(script)) throw new Error(`bad script name "${script}"`);
    const events: LogEvent[] = [];
    for (let day = 0; day < DAYS; day++) {
      const rows = await fetchRange(
        client,
        (since, until) =>
          `SELECT ${EVENT_COLUMNS} FROM logs.workersLogs WHERE scriptName = '${script}' AND timestamp >= ${since} AND timestamp < ${until} AND logType = 'cf-worker-event' LIMIT ${MAX_ROWS}`,
        sinceMs + day * DAY_MS,
        sinceMs + (day + 1) * DAY_MS,
      );
      events.push(...rows.map(eventFromRow));
    }
    const section = scriptSection(script, sinceMs, nowMs, events);
    lines.push(...section.lines, "");
    problems.push(...section.problems);
  }
  if (problems.length > 0) lines.push("**Failed:**", "", ...problems.map((p) => `- ${mdCell(p)}`), "");
  return { text: lines.join("\n"), exitCode: problems.length > 0 ? 1 : 0 };
}

if (import.meta.main) {
  const args = parseWeeklyArgs(process.argv.slice(2));
  if ("error" in args) {
    console.error(`${args.error}\n${USAGE}`);
    process.exit(2);
  }
  const credentials = credentialsFromEnv(process.env);
  if (credentials === null) {
    console.error("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set");
    process.exit(1);
  }
  try {
    const { text, exitCode } = await runWeekly({ client: sqlClient(credentials), scripts: args.scripts, nowMs: Date.now() });
    console.log(text);
    process.exitCode = exitCode;
  } catch (e) {
    console.error(`CPU weekly report failed: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
