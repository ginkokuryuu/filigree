// The board's manual order (Task 2.5): the contract every reader of `issues.sort_order` shares, the web
// client's board and any server-side order (Phase 3's SQL compiler, Task 4.4's cross-project merge).
//
// An issue's order key is its `sortOrder`, else `NULL_ORDER_BASE + number`: issues never placed by hand
// sort after every placed one, by number, and a card can be dropped between two of them with one write
// (its explicit key then lies in the `NULL_ORDER_BASE` band, between their implicit ones). Placements made
// by drags start near 0 and move by ±1, so they stay far below the band. Ties break by number, then id.

/** The base of the implicit keys of issues never placed by hand. */
export const NULL_ORDER_BASE = 2 ** 20;

/** The same order in SQL, for an `ORDER BY` over `issues` (a pending create cannot be in the table). */
export const MANUAL_ORDER_SQL = `COALESCE(sort_order, ${NULL_ORDER_BASE} + number), number, id`;

/** What the order reads of an issue: `number` is null for a pending create (it sorts last). */
export interface Placeable {
  id: string;
  number: number | null;
  sortOrder: number | null;
}

/** The manual order key of an issue. */
export function manualKey(issue: Pick<Placeable, "number" | "sortOrder">): number {
  if (issue.sortOrder !== null) return issue.sortOrder;
  return issue.number === null ? Infinity : NULL_ORDER_BASE + issue.number;
}

/** The comparator of the manual order. */
export function compareManual(a: Placeable, b: Placeable): number {
  return manualKey(a) - manualKey(b) || (a.number ?? Infinity) - (b.number ?? Infinity) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Below this gap a midpoint loses precision (about 30 bisections of a gap of 1): rebalance instead. */
export const MIN_ORDER_GAP = 1e-9;
/** The most issues a rebalance places, the dropped one included: one transaction (50 ops). */
export const REBALANCE_MAX = 50;

/**
 * The `sortOrder` patches that put the card `draggedId` at `index` of `column` (the column's cards in
 * manual order, without the dragged one): usually the midpoint between its neighbours' keys, or one step
 * past the only neighbour. When that gap is under `MIN_ORDER_GAP`, a window of at most `REBALANCE_MAX`
 * cards around the drop (the dragged one included) is spaced out evenly between the keys just outside it,
 * keeping the column's order. Of the windows that hold the drop, it takes the one with the widest spacing,
 * so the gaps it opens are at least `MIN_ORDER_GAP` whenever any window can open them (always when the
 * drop is within 49 cards of an end of the column, where the window is unbounded).
 */
export function planDrop(column: readonly Placeable[], index: number, draggedId: string): { id: string; sortOrder: number }[] {
  const at = Math.max(0, Math.min(index, column.length));
  const keyAt = (i: number): number | undefined => {
    const card = column[i];
    if (card === undefined) return undefined;
    const key = manualKey(card);
    return Number.isFinite(key) ? key : undefined;
  };
  const prev = keyAt(at - 1);
  const next = keyAt(at);
  if (prev !== undefined && next !== undefined) {
    if (next - prev >= MIN_ORDER_GAP) return [{ id: draggedId, sortOrder: prev + (next - prev) / 2 }];
  } else if (prev !== undefined) {
    return [{ id: draggedId, sortOrder: prev + 1 }];
  } else if (next !== undefined) {
    return [{ id: draggedId, sortOrder: next - 1 }];
  } else {
    return [{ id: draggedId, sortOrder: 0 }];
  }

  // Rebalance. A window [start, end) of neighbours plus the dragged card; its keys are spaced between
  // low (the key before it) and high (the key after it), or by 1 where the window reaches an end.
  const neighbours = REBALANCE_MAX - 1;
  const spacing = (start: number, end: number): number => {
    const low = keyAt(start - 1);
    const high = keyAt(end);
    if (low === undefined || high === undefined) return Infinity;
    return (high - low) / (end - start + 2);
  };
  let best = { start: Math.max(0, at - neighbours), end: 0, gap: -Infinity };
  for (let start = Math.max(0, at - neighbours); start <= at; start++) {
    const end = Math.min(column.length, start + neighbours);
    if (end < at) continue;
    const gap = spacing(start, end);
    if (gap > best.gap || (gap === best.gap && Math.abs(start + end - 2 * at) < Math.abs(best.start + best.end - 2 * at))) {
      best = { start, end, gap };
    }
  }
  const { start, end } = best;
  const ids = [...column.slice(start, at).map((c) => c.id), draggedId, ...column.slice(at, end).map((c) => c.id)];
  const low = keyAt(start - 1);
  const high = keyAt(end);
  const n = ids.length;
  const keyOf = (i: number): number => {
    if (low !== undefined && high !== undefined) return low + ((high - low) * (i + 1)) / (n + 1);
    if (low !== undefined) return low + i + 1;
    if (high !== undefined) return high - (n - i);
    return i;
  };
  return ids.map((id, i) => ({ id, sortOrder: keyOf(i) }));
}

/** A keyboard or menu move of a card within its column (the alternative to dragging, WCAG 2.5.7). */
export type CardMove = "top" | "up" | "down" | "bottom";

/**
 * Where `id` goes among the column's other cards for `move`, as `planDrop`'s index; null when it is
 * already there (the top card moving up, the last moving down) or not in the column.
 */
export function moveIndex(columnIds: readonly string[], id: string, move: CardMove): number | null {
  const at = columnIds.indexOf(id);
  if (at < 0) return null;
  const last = columnIds.length - 1;
  const to = move === "top" ? 0 : move === "up" ? at - 1 : move === "down" ? at + 1 : last;
  if (to < 0 || to > last || to === at) return null;
  // Among the others (the card left out), the index the card lands at is the same as its new position.
  return to;
}
