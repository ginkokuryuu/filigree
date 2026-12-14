import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { OVERSCAN, useDeferredOverscan } from "./virtual-issue-list";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => vi.useRealTimers());

/**
 * A stand-in for the list: one row in view plus `useDeferredOverscan`'s rows around it, keyed by issue as the list
 * keys them. `rows` is the groups' content; `filter` the page's query.
 */
let update: (next: { rows: string[]; filter: string }) => void = () => {};
function List() {
  const [state, setState] = useState({ rows: ["a", "b", "c"], filter: "" });
  update = setState;
  const overscan = useDeferredOverscan(state.filter);
  const shown = state.rows.slice(0, 1 + Math.min(overscan, state.rows.length - 1));
  return (
    <div>
      {shown.map((id) => (
        <a key={id} href={`#${id}`} data-issue-id={id}>
          {id}
        </a>
      ))}
    </div>
  );
}

describe("useDeferredOverscan", () => {
  it("a remote edit leaves a focused overscan row mounted; a keystroke's filter drops the overscan for a frame (fix round 2)", () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() => root.render(<List />));
    expect(host.querySelectorAll("a")).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(50));
    expect(OVERSCAN).toBeGreaterThanOrEqual(2);
    expect(host.querySelectorAll("a")).toHaveLength(3);
    // Focus a row that exists only through the overscan.
    const focused = host.querySelector<HTMLElement>('[data-issue-id="c"]')!;
    focused.focus();
    expect(document.activeElement).toBe(focused);
    // Another member's edit changes the groups, not the filter: the row stays, and keeps the focus.
    act(() => update({ rows: ["a", "b", "c", "d"], filter: "" }));
    expect(host.querySelector('[data-issue-id="c"]')).toBe(focused);
    expect(document.activeElement).toBe(focused);
    // A keystroke changes the filter: the frame shows the row in view only; the overscan follows.
    act(() => update({ rows: ["a", "b", "c", "d"], filter: "x" }));
    expect(host.querySelectorAll("a")).toHaveLength(1);
    act(() => void vi.advanceTimersByTime(50));
    expect(host.querySelectorAll("a")).toHaveLength(Math.min(4, 1 + OVERSCAN));
    act(() => root.unmount());
    host.remove();
  });
});
