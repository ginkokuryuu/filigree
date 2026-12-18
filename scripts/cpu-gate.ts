// The decision of the CPU budget gate (Task 1.9; on Workers Logs since Task 2.10), separate from the SQL API
// queries in check-cpu-budget.ts so it can be unit-tested (cpu-gate.test.ts).
//
// Source: Workers Logs (`logs.workersLogs`, workers-logs.ts), which has a row for every invocation of the Worker and
// of its Durable Objects, with its CPU (`$workers.cpuTimeMs`, floored to whole ms) and outcome, and the route marks
// (apps/worker/src/route-mark.ts): log lines with the same `requestId` and execution model as their invocation, which
// name its route, say whether it was its isolate's first ("cold") or a later one ("warm"), and flag the first call of
// a route in its isolate (`first`). A Durable Object invocation has its own `requestId`, not its caller's (no id had
// two invocation rows over the 7 days to 2026-12-15), so each object row is joined to its own mark. An invocation
// without a mark is labelled from its path (workers-logs.ts `routeFromEvent`) and counted as warm.
//
// CPU is floored, so every line is compared with `>=`: a floored 10 means a true 10.0 to 10.99 ms, over the limit.
// Rules, for the invocations in one load window:
//   - tripwire: an invocation whose outcome says Cloudflare stopped it at a limit (`exceededCpu`; also
//     `exceededMemory` and the like) fails, on any route, the Worker's or an object's, `/mcp` included. Listed by
//     route;
//   - a warm invocation at WARM_CAP_MS (20 ms) or more fails: a real regression;
//   - the 10 ms rule (LIMIT_MS, the Free plan's limit) is a share: the window fails when more than OVER_LIMIT_SHARE
//     (1 %) of its warm invocations are at 10 ms or more. Garbage collection put single warm requests at 10.9 to
//     15.6 ms on staging (2026-12-14, controller ruling; plan Task 2.11 cuts those spikes): one of them does not turn
//     CI red, a route that is over 10 ms as a rule does;
//   - per route (the design line, ported from the Analytics Engine gate): a route with at least P99_MIN_INVOCATIONS
//     (100) marked invocations in the window, or listed by the load (`routeCounts`), fails when more than
//     OVER_LINE_SHARE (1 %) of its judged invocations are warm at LINE_MS (7 ms) or more, its p99 above the line.
//     Below 100 a nearest-rank p99 is the maximum, so smaller routes are held to the 10 ms rules only (ruling
//     2026-12-13). Judged: the route's marked invocations less its excluded first calls. First calls (controller
//     ruling 2026-12-15): the first call of a route pattern in an isolate (`"first": true`) pays V8's first-run
//     compilation, and after a deploy every route has one on each fresh isolate, about the whole 1 % allowance of a
//     110-call route. At most FIRST_EXCLUDED_MAX (5) of a route's flagged calls are left out of the rule, the
//     earliest: Workers Logs has no isolate id to count isolates by (its attributes name the script version and,
//     for an object, the object id, not the isolate), so the floor is a fixed cap (fix round 1). Flagged calls past
//     it are judged. Excluded calls stay under every other rule. A mark without `first` (every later call, and every
//     mark from a deploy before the flag) is judged: with no flags the rule applies to every marked call. A gated
//     route whose every call is flagged first is reported as suspicious and fails when more than half of its calls
//     are at 7 ms or more;
//   - a cold invocation at COLD_CAP_MS (50 ms) or more fails (a startup or bundle-size regression guard). Fresh
//     isolates put 10 to 19 ms on 1 to 3 ms routes on staging, so the warm rules count warm invocations only;
//   - `/mcp` (MCP_ROUTE, exactly `POST /mcp`; decision 0008, user ruling 2026-12-15): its first call on a fresh
//     instance costs up to 25 ms even with the startup warm-up. It is held only to the tripwire: left out of the
//     10 ms share, the 20 ms cap, the per-route 7 ms rule and the cold cap, and reported on a line of its own (count,
//     p50, p90, max, count at 10 ms or more). A path under `/mcp/` is marked `POST /mcp/*` and judged normally;
//   - unmarked invocations are judged by every rule but the per-route one (they have no route mark to group by);
//     the window fails when more than UNMARKED_MAX_SHARE (5 %) of its invocations are unmarked: logging is broken;
//   - fail closed: no Worker invocations, or no object invocations when the load drove some; an invocation whose CPU
//     is missing, negative or not a finite number; an invocation without an outcome (the tripwire would be blind);
//     any row standing for more than one invocation (`sampleInterval` ≠ 1: the rules need every invocation); a route
//     `load-staging.ts` lists (`routeCounts`) with fewer marked invocations in the window than it sent (its marks are
//     lost, which would turn its 7 ms rule off).
//
// `waitDecision` decides when the check stops waiting for rows to become queryable: until each source's rows stand
// for the invocations the load made, or, under sampling, until the raw row count stops growing. Workers Logs has not
// been sampled on staging (workers-logs.ts), so in practice it waits for the exact counts; the sampled branch is kept
// from the interim gate, and the rules fail any sampled row anyway.

import { ROUTE_MARK_PREFIX, type RouteMark, type Start } from "../apps/worker/src/route-mark.ts";
import { hasOutcome, isLimitOutcome, maxOf, percentile, readableCpu, str, type LogEvent, type Source } from "./workers-logs.ts";

/** The design line per route, in floored ms: at most `OVER_LINE_SHARE` of a gated route's invocations at or above it. */
export const LINE_MS = 7;
/** The Free plan's CPU limit per invocation, in floored ms: at most `OVER_LIMIT_SHARE` of warm invocations at or above it. */
export const LIMIT_MS = 10;
/** Floored ms at which any warm invocation fails. */
export const WARM_CAP_MS = 20;
/** Floored ms at which a cold invocation (an isolate's first) fails. */
export const COLD_CAP_MS = 50;
/** The share of a window's warm invocations allowed at `LIMIT_MS` or more. */
export const OVER_LIMIT_SHARE = 0.01;
/** The share of a gated route's judged invocations allowed warm at `LINE_MS` or more. */
export const OVER_LINE_SHARE = 0.01;
/** Invocations a route needs before the per-route rule applies (below 100, nearest-rank p99 is the maximum). */
export const P99_MIN_INVOCATIONS = 100;
/** The most first calls of one route left out of the 7 ms rule in a window (no isolate id to count isolates by). */
export const FIRST_EXCLUDED_MAX = 5;
/** The share of a window's invocations allowed without a route mark. */
export const UNMARKED_MAX_SHARE = 0.05;
/** The route held only to the tripwire (decision 0008): exactly this label, never a path under it. */
export const MCP_ROUTE = "POST /mcp";

/** One invocation with its route mark joined on. */
export type Invocation = LogEvent & {
  /** The route mark's route, or the event's own label when it has no mark. */
  route: string;
  start: Start;
  marked: boolean;
  /** The first call of its route in its isolate (the mark's `first`); false when unmarked or not flagged. */
  first: boolean;
  txId?: string;
};

/** A route mark from its log line, or null when the line is not one. A mark without `start` (older deploys) is warm. */
export function parseMark(message: string): RouteMark | null {
  if (!message.startsWith(ROUTE_MARK_PREFIX)) return null;
  try {
    const mark = JSON.parse(message.slice(ROUTE_MARK_PREFIX.length)) as unknown;
    if (typeof mark !== "object" || mark === null || typeof (mark as RouteMark).route !== "string") return null;
    return mark as RouteMark;
  } catch {
    return null;
  }
}

/** A route-mark log row: its `requestId`, where it ran (`$workers.executionModel`), and the mark. */
export type MarkRow = { requestId: string; source: Source; at: string; mark: RouteMark };

/** A `cf-worker` row whose message is a route mark (selected with its `model`), or null. */
export function markFromRow(row: Record<string, unknown>): MarkRow | null {
  const mark = parseMark(str(row.message));
  if (mark === null) return null;
  return { requestId: str(row.requestId), source: str(row.model) === "durableObject" ? "object" : "worker", at: str(row.timestamp), mark };
}

/**
 * Joins each invocation to its route mark by `requestId` and source (Worker or object), so a Worker mark can never
 * label an object invocation or the other way round. A key has one invocation and one mark; should one have several
 * of either, they are paired in time order and any left over go unmarked. Returns the invocations and the marks no
 * invocation took (their invocation's row is missing).
 */
export function joinMarks(events: readonly LogEvent[], marks: readonly MarkRow[]): { invocations: Invocation[]; orphanMarks: MarkRow[] } {
  const key = (requestId: string, source: Source) => `${source} ${requestId}`;
  const byKey = new Map<string, MarkRow[]>();
  for (const m of [...marks].sort((a, b) => a.at.localeCompare(b.at))) {
    const k = key(m.requestId, m.source);
    const list = byKey.get(k);
    if (list) list.push(m);
    else byKey.set(k, [m]);
  }
  const invocations = [...events]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map((e): Invocation => {
      const m = byKey.get(key(e.requestId, e.source))?.shift();
      if (m === undefined) return { ...e, route: e.label, start: "warm", marked: false, first: false };
      return {
        ...e,
        route: m.mark.route,
        start: m.mark.start === "cold" ? "cold" : "warm",
        marked: true,
        first: m.mark.first === true,
        ...(m.mark.txId ? { txId: m.mark.txId } : {}),
      };
    });
  return { invocations, orphanMarks: [...byKey.values()].flat() };
}

export const isMcp = (i: Invocation): boolean => i.route === MCP_ROUTE;
const readable = (i: Invocation): boolean => readableCpu(i.cpuMs);

/** Warm invocations held to the 10 ms share (`/mcp` and unreadable ones left out), and how many are at 10 ms or more. */
export type WarmTally = { invocations: number; overLimit: number; share: number };

export function warmTally(list: readonly Invocation[]): WarmTally {
  let invocations = 0;
  let overLimit = 0;
  for (const i of list) {
    if (i.start === "cold" || isMcp(i) || !readable(i)) continue;
    invocations++;
    if (i.cpuMs >= LIMIT_MS) overLimit++;
  }
  return { invocations, overLimit, share: invocations === 0 ? 0 : overLimit / invocations };
}

export type RouteSummary = {
  route: string;
  source: Source;
  /** Invocations in the window, cold and unmarked ones included. */
  n: number;
  cold: number;
  /** Invocations without a route mark (labelled from their path; not judged by the 7 ms rule). */
  unmarked: number;
  p50Ms: number | null;
  p99Ms: number | null;
  maxWarmMs: number | null;
  maxColdMs: number | null;
  /** First calls left out of the 7 ms rule (at most `FIRST_EXCLUDED_MAX`). */
  firstCalls: number;
  /** The invocations the 7 ms rule judges (marked, less the excluded first calls), and of those, warm at `LINE_MS` or more. */
  lineN: number;
  over7: number;
  /** Warm invocations at `LIMIT_MS` or more, first calls included. */
  over10: number;
  /** Whether the per-route 7 ms rule applied (100+ marked invocations, or listed by the load; never `/mcp`). */
  lineGated: boolean;
  /** A gated route whose every marked call is flagged first (isolate churn, or a broken flag). */
  allFirst: boolean;
  /** Outcomes other than `ok`, as `outcome × n` (`(none)` for a missing outcome). */
  outcomes: string;
};

/** `/mcp`'s own line (decision 0008). */
export type McpSummary = { n: number; p50Ms: number | null; p90Ms: number | null; maxMs: number | null; over10: number };

export type GateResult = { routes: RouteSummary[]; mcp: McpSummary; warm: WarmTally; unmarked: number; failures: string[] };

export type GateOptions = {
  /** Whether the load drove object invocations (an empty object source then fails). */
  expectObjects?: boolean;
  /** load-staging.ts's exact counts of the routes it drove to 100+ invocations. */
  routeCounts?: ReadonlyMap<string, number>;
};

const percent = (share: number) => `${Math.round(share * 10_000) / 100} %`;
export const outcomeLabel = (outcome: string): string => outcome || "(none)";

function describe(i: Invocation): string {
  const cpu = readable(i) ? `${i.cpuMs} ms CPU` : `no readable CPU (${i.cpuMs})`;
  const start = i.marked ? `${i.start}${i.first ? ", first call of the route in its isolate" : ""}` : "unmarked, held as warm";
  return `${i.route} (${i.source} ${i.eventType}, ${start}) at ${i.at} UTC: ${cpu}, ${i.wallMs} ms wall, outcome ${outcomeLabel(i.outcome)}${i.txId ? `, tx ${i.txId}` : ""}`;
}

/** Applies the rules above to one window's invocations. */
export function evaluateGate(invocations: readonly Invocation[], options: GateOptions = {}): GateResult {
  const { expectObjects = true, routeCounts = new Map<string, number>() } = options;
  const failures: string[] = [];
  const worker = invocations.filter((i) => i.source === "worker");
  if (worker.length === 0) failures.push("no Worker invocations in the window: is the window right, and is Workers Logs ingesting?");
  if (expectObjects && invocations.length === worker.length) failures.push("no Durable Object invocations in the window, though the load drove some");

  const sampled = invocations.filter((i) => i.sampleInterval !== 1);
  if (sampled.length > 0) {
    failures.push(
      `${sampled.length} rows do not stand for exactly one invocation (sampleInterval ${[...new Set(sampled.map((i) => String(i.sampleInterval)))].join(", ")}): the rules need every invocation; is head sampling below 1?`,
    );
  }
  for (const i of invocations) if (!readable(i)) failures.push(`no readable CPU: ${describe(i)}`);
  for (const i of invocations) if (!hasOutcome(i.outcome)) failures.push(`no outcome, so the exceeded* tripwire cannot see it: ${describe(i)}`);

  const unmarked = invocations.filter((i) => !i.marked).length;
  if (invocations.length > 0 && unmarked / invocations.length > UNMARKED_MAX_SHARE) {
    failures.push(
      `${unmarked} of ${invocations.length} invocations have no route mark (${percent(unmarked / invocations.length)}), more than ${percent(UNMARKED_MAX_SHARE)}: is route-mark logging (TRACE_ROUTES) broken, or are marks still ingesting?`,
    );
  }

  // Tripwire, by route.
  const limited = new Map<string, Invocation[]>();
  for (const i of invocations) {
    if (!isLimitOutcome(i.outcome)) continue;
    const list = limited.get(i.route);
    if (list) list.push(i);
    else limited.set(i.route, [i]);
  }
  for (const [route, list] of [...limited].sort(([a], [b]) => a.localeCompare(b))) {
    failures.push(`limit exceeded on ${route}: ${list.length} invocation${list.length === 1 ? "" : "s"}: ${list.map(describe).join("; ")}`);
  }

  for (const i of invocations) {
    if (isMcp(i) || !readable(i) || isLimitOutcome(i.outcome)) continue;
    if (i.start === "cold" ? i.cpuMs >= COLD_CAP_MS : i.cpuMs >= WARM_CAP_MS) {
      failures.push(`${i.start === "cold" ? `cold invocation at the ${COLD_CAP_MS} ms cap or more` : `warm invocation at the ${WARM_CAP_MS} ms cap or more`}: ${describe(i)}`);
    }
  }

  const warm = warmTally(invocations);
  if (warm.share > OVER_LIMIT_SHARE) {
    const over = invocations.filter((i) => i.start === "warm" && !isMcp(i) && readable(i) && i.cpuMs >= LIMIT_MS);
    failures.push(
      `${warm.overLimit} of ${warm.invocations} warm invocations at ${LIMIT_MS} ms or more (${percent(warm.share)}), more than ${percent(OVER_LIMIT_SHARE)}: ${over.map(describe).join("; ")}`,
    );
  }

  const byRoute = new Map<string, Invocation[]>();
  for (const i of invocations) {
    const list = byRoute.get(i.route);
    if (list) list.push(i);
    else byRoute.set(i.route, [i]);
  }
  const routes = [...byRoute.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([route, list]): RouteSummary => {
      const cpus = list.filter(readable);
      const warmCpus = cpus.filter((i) => i.start === "warm").map((i) => i.cpuMs);
      const coldCpus = cpus.filter((i) => i.start === "cold").map((i) => i.cpuMs);
      const all = cpus.map((i) => i.cpuMs);
      const marked = list.filter((i) => i.marked);
      // `list` is in time order (joinMarks), so the excluded first calls are the earliest ones.
      const excluded = new Set(marked.filter((i) => i.first).slice(0, FIRST_EXCLUDED_MAX));
      const judged = marked.filter((i) => !excluded.has(i));
      const over7 = judged.filter((i) => i.start === "warm" && readable(i) && i.cpuMs >= LINE_MS).length;
      const lineGated = route !== MCP_ROUTE && (marked.length >= P99_MIN_INVOCATIONS || routeCounts.has(route));
      if (lineGated && over7 > OVER_LINE_SHARE * judged.length) {
        failures.push(
          `${route}: ${over7} of ${judged.length} judged invocations (marked, first calls left out) warm at ${LINE_MS} ms or more, more than ${percent(OVER_LINE_SHARE)} (p99 at or above ${LINE_MS} ms)`,
        );
      }
      const allFirst = lineGated && marked.length > 0 && marked.every((i) => i.first);
      if (allFirst) {
        const atLine = marked.filter((i) => readable(i) && i.cpuMs >= LINE_MS).length;
        if (atLine > marked.length / 2) {
          failures.push(`${route}: suspicious, every one of its ${marked.length} calls is flagged first, and ${atLine} of them are at ${LINE_MS} ms or more (more than half)`);
        }
      }
      const outcomes = new Map<string, number>();
      for (const i of list) if (i.outcome !== "ok") outcomes.set(outcomeLabel(i.outcome), (outcomes.get(outcomeLabel(i.outcome)) ?? 0) + 1);
      return {
        route,
        source: list[0]!.source,
        n: list.length,
        cold: list.filter((i) => i.start === "cold").length,
        unmarked: list.length - marked.length,
        p50Ms: all.length === 0 ? null : percentile(all, 0.5),
        p99Ms: all.length === 0 ? null : percentile(all, 0.99),
        maxWarmMs: maxOf(warmCpus),
        maxColdMs: maxOf(coldCpus),
        firstCalls: excluded.size,
        lineN: judged.length,
        over7,
        over10: warmCpus.filter((c) => c >= LIMIT_MS).length,
        lineGated,
        allFirst,
        outcomes: [...outcomes].map(([o, k]) => `${o} × ${k}`).join(", "),
      };
    });

  for (const [route, sent] of routeCounts) {
    const seen = byRoute.get(route)?.filter((i) => i.marked).length ?? 0;
    if (seen < sent) failures.push(`${route}: the load sent ${sent}, the window has ${seen} invocations with its mark: route marks lost?`);
  }

  const mcpCpus = invocations.filter((i) => isMcp(i) && readable(i)).map((i) => i.cpuMs);
  const mcp: McpSummary = {
    n: invocations.filter(isMcp).length,
    p50Ms: mcpCpus.length === 0 ? null : percentile(mcpCpus, 0.5),
    p90Ms: mcpCpus.length === 0 ? null : percentile(mcpCpus, 0.9),
    maxMs: maxOf(mcpCpus),
    over10: mcpCpus.filter((c) => c >= LIMIT_MS).length,
  };
  return { routes, mcp, warm, unmarked, failures };
}

/**
 * Parses `--route-counts`: a JSON object from route mark to its exact invocation count, each an integer of at
 * least `P99_MIN_INVOCATIONS` (load-staging.ts lists only those). Throws on anything else, so a malformed value
 * can never turn into an empty list.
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

export type Represented = { worker: number; object: number };

/** One source at one poll: the invocations its rows stand for (sum of `sampleInterval`), and how many rows that is. */
export type DatasetCount = { represented: number; rows: number };

/** One poll of both sources, plus the route-mark count when polled (Task 4.2, carried from 2.10 review). */
export type Poll = { worker: DatasetCount; object: DatasetCount; marks?: number };

export type WaitDecision = { action: "done"; reason: string } | { action: "wait" } | { action: "fail"; reason: string };

/** Under sampling, the share of the expected invocations the rows must stand for before a plateau may end the wait. */
export const SAMPLED_FLOOR = 0.9;
/** Under sampling, how many consecutive polls with the same raw row count make a plateau (two without growth). */
const PLATEAU_POLLS = 3;

/** `null`: this source is settled; otherwise why it is not. */
function datasetShortfall(name: string, history: readonly DatasetCount[], expected: number): string | null {
  const now = history[history.length - 1]!;
  if (now.represented >= expected) return null;
  const of = `${name}: rows stand for ${now.represented} of ${expected} invocations`;
  // Sampled when the rows stand for more invocations than there are rows. An exact count has no such excuse: a
  // plateau short of it only means ingestion stopped early, and the missing rows could be the ones over the limit.
  if (now.represented === now.rows) return `${of}, no sampling observed`;
  if (now.represented < SAMPLED_FLOOR * expected) return `${of}, under ${SAMPLED_FLOOR * 100} % of them`;
  const recent = history.slice(-PLATEAU_POLLS);
  if (recent.length < PLATEAU_POLLS || recent.some((d) => d.rows !== now.rows)) {
    return `${name}: rows still growing (${now.rows} stored, standing for ${now.represented} of ${expected} invocations)`;
  }
  return null;
}

/**
 * Whether to stop waiting for the window's rows, from the polls so far (the last is now). A source is settled when
 * its rows stand for at least the invocations the load made (other traffic in the window only adds), or, when it
 * is sampled (the rows stand for more invocations than there are rows), once its raw row count has not grown over
 * two consecutive polls and the rows stand for at least 90 % of them. Done when both are settled; otherwise it
 * waits, and at the deadline fails with each unsettled source's reason, because the missing rows could be the ones
 * over the limit.
 */
export function waitDecision(history: readonly Poll[], expected: Represented, atDeadline: boolean): WaitDecision {
  const unsettled = [
    datasetShortfall("Worker", history.map((p) => p.worker), expected.worker),
    datasetShortfall("object", history.map((p) => p.object), expected.object),
  ].filter((reason): reason is string => reason !== null);
  const now = history[history.length - 1]!;
  if (unsettled.length === 0 && now.marks !== undefined) {
    const totalRows = now.worker.rows + now.object.rows;
    const minMarks = Math.ceil((1 - UNMARKED_MAX_SHARE) * totalRows);
    if (totalRows > 0 && now.marks < minMarks) {
      unsettled.push(`route marks: ${now.marks} of at least ${minMarks} (${totalRows} invocation rows)`);
    }
  }
  if (unsettled.length === 0) {
    return {
      action: "done",
      reason: `rows stand for ${now.worker.represented} Worker and ${now.object.represented} object invocations (${now.worker.rows} and ${now.object.rows} rows${now.marks === undefined ? "" : `, ${now.marks} marks`}) against the ${expected.worker} and ${expected.object} the load made`,
    };
  }
  if (!atDeadline) return { action: "wait" };
  return { action: "fail", reason: `gave up waiting: ${unsettled.join("; ")}` };
}
