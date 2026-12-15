// Agent rate limits (Task 3.10, decision 0008): per connected agent, `(userId, clientName)`, at most
// `AGENT_WRITES_PER_MINUTE` write transactions and `AGENT_DELETES_PER_MINUTE` delete transactions in any 60 s; read tools
// are not limited. A tool call takes its charge for all of its transactions at once, before it sends the first, and is
// refused whole when that would pass the limit (fix round 1: charged per transaction, not per call). Kept in memory in the
// workspace object (0 rows written: a row per call would add 10-20 % to every MCP write). When the object wakes, an
// agent's first call rebuilds its window from the last minute of `applied_tx` (a read of one key range, 0 rows written), so a
// restart does not reset the limit. Eviction needs about 10 s idle, so at most one window's burst gets through twice.
import type { Actor } from "@filigree/sync";
import { agentKey } from "../workspace/apply";

export const AGENT_WRITES_PER_MINUTE = 60;
export const AGENT_DELETES_PER_MINUTE = 10;
export const RATE_WINDOW_MS = 60_000;
/** Actors one object tracks at once; the least recently used is dropped first (and warm-starts again). */
export const RATE_ACTORS_MAX = 1_000;
/** Most transactions one tool call may take its charge for (an `update_issue` that moves and edits takes 2). */
export const CHARGE_MAX = 10;

/** What a transaction is charged as: `write`, or `delete` (`delete_issue`, `restore_issue` and the `archive_*` tools). */
export type CallKind = "write" | "delete";

const LIMIT: Record<CallKind, number> = { write: AGENT_WRITES_PER_MINUTE, delete: AGENT_DELETES_PER_MINUTE };

/** A past transaction: when, and its kind. */
export type PastCall = { at: number; kind: CallKind };

type Window = Record<CallKind, number[]>;

export class AgentRateLimiter {
  private readonly windows = new Map<string, Window>();

  /** `warmStart`: the actor's transactions since `since`, read when the object first sees the actor (`recentAgentCalls`). */
  constructor(private readonly warmStart: (actor: Actor, since: number) => PastCall[]) {}

  /**
   * Takes `count` transactions of `kind` for `actor` at `now`, all or none: true when they fit within the limit with the
   * last 60 s (and are counted), false when they do not (nothing is counted).
   */
  take(actor: Actor, kind: CallKind, now: number, count = 1): boolean {
    const key = agentKey(actor);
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
    if (calls.length + count > LIMIT[kind]) return false;
    for (let i = 0; i < count; i++) calls.push(now);
    return true;
  }
}

/** The text a UUIDv7 made at `ms` starts with (`hhhhhhhh-hhhh`, 48 bits of milliseconds): ids sort by it. */
export function uuidv7Prefix(ms: number): string {
  const h = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0").slice(-12);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}`;
}

/** The time a UUIDv7 was made (its first 48 bits), or null for anything else. */
export function uuidv7Time(id: string): number | null {
  const m = /^([0-9a-f]{8})-([0-9a-f]{4})-7/i.exec(id);
  return m === null ? null : parseInt(m[1]! + m[2]!, 16);
}

/**
 * The agent's transactions applied after `since` (fix round 1): from `applied_tx`, not `sync_log`, so no change payload is
 * ever read. The MCP tools make their transaction ids as UUIDv7, so the last minute is one range of the table's key,
 * `tx_id` from `since`'s prefix to a minute past now; SQL keeps the agent's rows by `result`'s `a` and reads `d` (a
 * destructive op, so a `delete`), both written by apply. Each row is one transaction, its time the id's. Transactions
 * applied before the fields existed are not seen.
 */
export function recentAgentCalls(sql: SqlStorage, actor: Actor, since: number): PastCall[] {
  return sql
    .exec<{ tx_id: string; d: number | null }>(
      "SELECT tx_id, json_extract(result, '$.d') AS d FROM applied_tx WHERE tx_id >= ? AND tx_id < ? AND json_extract(result, '$.a') = ?",
      uuidv7Prefix(since),
      uuidv7Prefix(since + 2 * RATE_WINDOW_MS),
      agentKey(actor),
    )
    .toArray()
    .flatMap((r) => {
      const at = uuidv7Time(r.tx_id);
      return at === null || at <= since ? [] : [{ at, kind: r.d === 1 ? ("delete" as const) : ("write" as const) }];
    });
}
