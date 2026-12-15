// Agent rate limits (Task 3.10, decision 0008): per `(userId, clientName)`, at most `AGENT_WRITES_PER_MINUTE` write
// tool calls and `AGENT_DELETES_PER_MINUTE` delete tool calls in any 60 s; read tools are not limited. Kept in memory
// in the workspace object (0 rows written: a row per call would add 10-20 % to every MCP write). When the object
// wakes, an actor's first call rebuilds its window from the tail of `sync_log` (a read, 0 rows written), so a restart
// does not reset the limit. Eviction needs about 10 s idle, so at most one window's burst gets through twice.
import type { Actor } from "@filigree/sync";

export const AGENT_WRITES_PER_MINUTE = 60;
export const AGENT_DELETES_PER_MINUTE = 10;
export const RATE_WINDOW_MS = 60_000;
/** Actors one object tracks at once; the least recently used is dropped first (and warm-starts again from the log). */
export const RATE_ACTORS_MAX = 1_000;
/** Most `sync_log` rows one warm start reads (newest first): a bound on its CPU however busy the minute was. */
export const WARM_START_ROWS_MAX = 2_000;

/** What a tool call is charged as: `write`, or `delete` (`delete_issue`, `restore_issue` and the `archive_*` tools). */
export type CallKind = "write" | "delete";

const LIMIT: Record<CallKind, number> = { write: AGENT_WRITES_PER_MINUTE, delete: AGENT_DELETES_PER_MINUTE };

/** A past call: when, and its kind. */
export type PastCall = { at: number; kind: CallKind };

type Window = Record<CallKind, number[]>;

const actorKey = (a: Actor): string => JSON.stringify([a.userId, a.via]);

export class AgentRateLimiter {
  private readonly windows = new Map<string, Window>();

  /** `warmStart`: the actor's calls since `since`, read when the object first sees the actor (`recentAgentCalls`). */
  constructor(private readonly warmStart: (actor: Actor, since: number) => PastCall[]) {}

  /**
   * Takes one call of `kind` for `actor` at `now`: true when it is within the limit (and is counted), false when the
   * last 60 s already hold the limit's worth (not counted).
   */
  take(actor: Actor, kind: CallKind, now: number): boolean {
    const key = actorKey(actor);
    const since = now - RATE_WINDOW_MS;
    let w = this.windows.get(key);
    if (w === undefined) {
      w = { write: [], delete: [] };
      for (const call of this.warmStart(actor, since)) w[call.kind].push(call.at);
      w.write.sort((a, b) => a - b);
      w.delete.sort((a, b) => a - b);
      if (this.windows.size >= RATE_ACTORS_MAX) this.windows.delete(this.windows.keys().next().value!);
    } else {
      this.windows.delete(key); // re-inserted below: the map's order is least recently used first
    }
    this.windows.set(key, w);
    const calls = w[kind];
    while (calls.length > 0 && calls[0]! <= since) calls.shift();
    if (calls.length >= LIMIT[kind]) return false;
    calls.push(now);
    return true;
  }
}

/**
 * The actor's transactions committed after `since`, from the tail of `sync_log` (newest first, stopping at the first
 * older row or after `WARM_START_ROWS_MAX` rows): one call per transaction, a `delete` when one of its changes sets or
 * clears `deletedAt` or `archivedAt` (an update), else a `write`. A transaction that logged no change is not seen, and
 * a tool call that sent several transactions counts as several: the warm start errs on the strict side.
 */
export function recentAgentCalls(sql: SqlStorage, actor: Actor, since: number): PastCall[] {
  const byTx = new Map<string, PastCall>();
  let read = 0;
  for (const row of sql.exec<{ tx_id: string; actor: string; action: string; data: string; created_at: number }>(
    "SELECT tx_id, actor, action, data, created_at FROM sync_log ORDER BY sync_id DESC",
  )) {
    if (row.created_at <= since || ++read > WARM_START_ROWS_MAX) break;
    if (!row.actor.includes(JSON.stringify(actor.userId))) continue;
    let a: { userId?: unknown; via?: unknown };
    try {
      a = JSON.parse(row.actor) as typeof a;
    } catch {
      continue;
    }
    if (a.userId !== actor.userId || (a.via ?? null) !== actor.via) continue;
    const isDelete = row.action === "update" && (row.data.includes('"deletedAt":') || row.data.includes('"archivedAt":'));
    const known = byTx.get(row.tx_id);
    if (known === undefined) byTx.set(row.tx_id, { at: row.created_at, kind: isDelete ? "delete" : "write" });
    else if (isDelete) known.kind = "delete";
  }
  return [...byTx.values()];
}
