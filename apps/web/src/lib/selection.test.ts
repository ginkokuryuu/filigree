import { describe, expect, it } from "vitest";
import { Selection } from "./selection";

describe("Selection (the API Task 2.7's keymap drives)", () => {
  it("J and K move the focus through the shown order, stopping at the ends", () => {
    const s = new Selection();
    s.setOrder(["a", "b", "c"]);
    expect(s.moveFocus(1)).toBe("a");
    expect(s.moveFocus(1)).toBe("b");
    expect(s.isFocused("b")).toBe(true);
    expect(s.isFocused("a")).toBe(false);
    expect(s.moveFocus(1)).toBe("c");
    expect(s.moveFocus(1)).toBe("c");
    expect(s.moveFocus(-1)).toBe("b");
    const fresh = new Selection();
    fresh.setOrder(["a", "b", "c"]);
    expect(fresh.moveFocus(-1)).toBe("c");
  });

  it("X toggles the focused issue; Shift selects a range from the last toggled one", () => {
    const s = new Selection();
    s.setOrder(["a", "b", "c", "d", "e"]);
    s.moveFocus(1);
    s.toggle();
    expect(s.ids).toEqual(["a"]);
    s.selectRange("d");
    expect(s.ids).toEqual(["a", "b", "c", "d"]);
    s.toggle("b");
    expect(s.ids).toEqual(["a", "c", "d"]);
    expect(s.size).toBe(3);
    s.clear();
    expect(s.size).toBe(0);
  });

  it("drops selected and focused issues the page no longer shows", () => {
    const s = new Selection();
    s.setOrder(["a", "b", "c"]);
    s.toggle("a");
    s.toggle("c");
    s.focus("c");
    s.setOrder(["a", "b"]);
    expect(s.ids).toEqual(["a"]);
    expect(s.focusedId).toBeNull();
  });
});

describe("Selection and collapsed groups (review minor 7)", () => {
  it("collapsing a group keeps its selected issues selected; filtering them out drops them", () => {
    const s = new Selection();
    s.setOrder(["a", "b", "c"]);
    s.toggle("b");
    s.toggle("c");
    // b's group collapses: b is no longer shown, but still in the filter.
    s.setOrder(["a", "c"], ["a", "b", "c"]);
    expect(s.ids).toEqual(["b", "c"]);
    expect(s.size).toBe(2);
    // J/K walk only what is shown.
    expect(s.moveFocus(1)).toBe("a");
    expect(s.moveFocus(1)).toBe("c");
    // A filter that hides b drops it.
    s.setOrder(["a", "c"], ["a", "c"]);
    expect(s.ids).toEqual(["c"]);
  });

  it("J and K ask the list to reveal the focus; a focus from Tab or a click does not", () => {
    const s = new Selection();
    s.setOrder(["a", "b"]);
    const before = s.revealRequest;
    s.focus("b");
    expect(s.revealRequest).toBe(before);
    s.moveFocus(-1);
    expect(s.revealRequest).toBe(before + 1);
    expect(s.focusedId).toBe("a");
  });
});
