import { describe, expect, it } from "vitest";
import { compareManual, manualKey, MIN_ORDER_GAP, moveIndex, NULL_ORDER_BASE, planDrop, type Placeable } from "./order";

const card = (id: string, number: number | null, sortOrder: number | null): Placeable => ({ id, number, sortOrder });

/** The column's order after applying `plan` and inserting `draggedId` at `at`. */
function applied(column: readonly Placeable[], plan: { id: string; sortOrder: number }[], draggedId: string): string[] {
  const keys = new Map(column.map((c) => [c.id, manualKey(c)]));
  for (const p of plan) keys.set(p.id, p.sortOrder);
  return [...keys.keys(), ...(keys.has(draggedId) ? [] : [draggedId])].sort((a, b) => keys.get(a)! - keys.get(b)!);
}

describe("manual order", () => {
  it("placed issues by sortOrder, then the rest by number, a pending create last", () => {
    const issues = [card("1", 1, null), card("2", 2, 5), card("3", 3, -1), card("4", 4, null), card("5", null, null)];
    expect([...issues].sort(compareManual).map((i) => i.id)).toEqual(["3", "2", "1", "4", "5"]);
    expect(manualKey(issues[0]!)).toBe(NULL_ORDER_BASE + 1);
    expect(manualKey(issues[4]!)).toBe(Infinity);
  });
});

describe("planDrop", () => {
  it("drops between two placed cards at their midpoint", () => {
    const column = [card("a", 1, 1), card("b", 2, 2), card("c", 3, 3)];
    expect(planDrop(column, 1, "x")).toEqual([{ id: "x", sortOrder: 1.5 }]);
    expect(planDrop(column, 0, "x")).toEqual([{ id: "x", sortOrder: 0 }]);
    expect(planDrop(column, 3, "x")).toEqual([{ id: "x", sortOrder: 4 }]);
    expect(planDrop([], 0, "x")).toEqual([{ id: "x", sortOrder: 0 }]);
  });

  it("drops among unplaced cards without placing them: they keep their place by number", () => {
    const column = [card("a", 1, 1), card("b", 7, null), card("c", 9, null)];
    // Between b (7) and c (9): an explicit key between their implicit ones, in the NULL_ORDER_BASE band.
    expect(planDrop(column, 2, "x")).toEqual([{ id: "x", sortOrder: NULL_ORDER_BASE + 8 }]);
    // Between a placed card and the first unplaced one.
    const between = planDrop(column, 1, "x")[0]!.sortOrder;
    expect(between).toBeGreaterThan(1);
    expect(between).toBeLessThan(NULL_ORDER_BASE + 7);
  });

  it("bisects until the gap falls under 1e-9, then rebalances the neighbours around the drop and opens the gap", () => {
    // Placed cards on both sides, far from the ends: the window is bounded, so the gap it opens is checked.
    let column = [
      ...Array.from({ length: 60 }, (_, i) => card(`l${i}`, i + 1, -100 + i)),
      card("a", 61, 0),
      card("b", 62, 1),
      ...Array.from({ length: 60 }, (_, i) => card(`r${i}`, 63 + i, 2 + i)),
    ];
    const at = 61; // between a and b
    let drops = 0;
    for (;;) {
      const id = `x${drops}`;
      const plan = planDrop(column, at, id);
      drops++;
      if (plan.length > 1) {
        expect(plan.length).toBeLessThanOrEqual(50);
        expect(plan.map((p) => p.id)).toContain(id);
        // The column keeps its order, and every gap the rebalance writes is open again.
        const expected = [...column.slice(0, at).map((c) => c.id), id, ...column.slice(at).map((c) => c.id)];
        expect(applied(column, plan, id)).toEqual(expected);
        const keys = plan.map((p) => p.sortOrder);
        for (let i = 1; i < keys.length; i++) expect(keys[i]! - keys[i - 1]!).toBeGreaterThanOrEqual(MIN_ORDER_GAP);
        // And the next drop at the same place is a midpoint again (3 rows, not a rebalance).
        const after = column.map((c) => ({ ...c, sortOrder: plan.find((p) => p.id === c.id)?.sortOrder ?? c.sortOrder }));
        after.splice(at, 0, card(id, 1000, plan.find((p) => p.id === id)!.sortOrder));
        expect(planDrop(after, at, "next")).toHaveLength(1);
        break;
      }
      column = [...column.slice(0, at), card(id, 100 + drops, plan[0]!.sortOrder), ...column.slice(at)];
      expect(drops).toBeLessThan(60);
    }
    expect(drops).toBeGreaterThan(25); // about 30 bisections of a gap of 1
  });

  it("near an end of the column the window reaches it, so the rebalance spaces cards by 1", () => {
    const column = [card("a", 1, 0), card("b", 2, 1e-10), card("c", 3, 2e-10)];
    const plan = planDrop(column, 1, "x");
    expect(plan.map((p) => p.id)).toEqual(["a", "x", "b", "c"]);
    const keys = plan.map((p) => p.sortOrder);
    for (let i = 1; i < keys.length; i++) expect(keys[i]! - keys[i - 1]!).toBeGreaterThanOrEqual(1);
  });

  it("a rebalance never takes more than 50 issues, keeps the order, and takes the widest window", () => {
    // Dense everywhere but one wide gap to the right of the drop, within reach of a window.
    const column = Array.from({ length: 300 }, (_, i) => card(`c${i}`, i + 1, i < 180 ? 1 + i * 1e-10 : 10 + i));
    const plan = planDrop(column, 150, "x");
    expect(plan.length).toBeLessThanOrEqual(50);
    const order = [...column.slice(0, 150).map((c) => c.id), "x", ...column.slice(150).map((c) => c.id)];
    expect(applied(column, plan, "x")).toEqual(order);
    const keys = plan.map((p) => p.sortOrder);
    for (let i = 1; i < keys.length; i++) expect(keys[i]! - keys[i - 1]!).toBeGreaterThanOrEqual(MIN_ORDER_GAP);
  });
});

describe("moveIndex (Move up / down / to top / to bottom)", () => {
  const ids = ["a", "b", "c", "d"];
  it("gives planDrop's index among the other cards", () => {
    expect(moveIndex(ids, "b", "down")).toBe(2);
    expect(moveIndex(ids, "b", "up")).toBe(0);
    expect(moveIndex(ids, "c", "top")).toBe(0);
    expect(moveIndex(ids, "b", "bottom")).toBe(3);
  });
  it("is null when the card is already there", () => {
    expect(moveIndex(ids, "a", "up")).toBeNull();
    expect(moveIndex(ids, "a", "top")).toBeNull();
    expect(moveIndex(ids, "d", "down")).toBeNull();
    expect(moveIndex(ids, "d", "bottom")).toBeNull();
    expect(moveIndex(ids, "z", "up")).toBeNull();
  });
  it("moves land where they say", () => {
    for (const move of ["top", "up", "down", "bottom"] as const) {
      const index = moveIndex(ids, "b", move)!;
      const others = ids.filter((x) => x !== "b");
      others.splice(index, 0, "b");
      const want = { top: ["b", "a", "c", "d"], up: ["b", "a", "c", "d"], down: ["a", "c", "b", "d"], bottom: ["a", "c", "d", "b"] }[move];
      expect(others).toEqual(want);
    }
  });
});
