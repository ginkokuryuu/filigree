import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ROW_PX, TOUCH_PX } from "@/components/issues/virtual-issue-list";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { TrashList } from "./trash";

vi.mock("@tanstack/react-router", () => ({ useRouter: () => ({ navigate: vi.fn() }) }));

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** `matchMedia` whose `(pointer: coarse)` the test flips, telling the listeners as a browser does. */
function pointerMedia() {
  let coarse = false;
  const listeners = new Set<() => void>();
  vi.stubGlobal("matchMedia", (query: string) => ({
    get matches() {
      return query === "(pointer: coarse)" && coarse;
    },
    addEventListener: (_: string, cb: () => void) => listeners.add(cb),
    removeEventListener: (_: string, cb: () => void) => listeners.delete(cb),
  }));
  return (next: boolean) => {
    coarse = next;
    for (const cb of [...listeners]) cb();
  };
}

const issue = (n: number) =>
  ({ id: `i${n}`, projectId: "p1", number: n, title: `Issue ${n}`, stateId: "s1", deletedAt: 1_000 + n, deletedBy: null }) as IssueView;

describe("the Trash list", () => {
  it("measures its rows again when the pointer turns coarse or fine", () => {
    const setCoarse = pointerMedia();
    // jsdom lays nothing out: give the scroller a size, so the rows in view render.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    const issues = [issue(1), issue(2), issue(3)];
    const store = {
      issues: new Map(issues.map((i) => [i.id, i])),
      projects: new Map([["p1", { id: "p1", key: "WEB" }]]),
      workflowStates: new Map(),
      members: new Map(),
      stateLook: () => ({}),
    };
    const runtime = { workspace: { id: "w1", name: "Team", slug: "team" }, store, client: {} } as unknown as WorkspaceRuntime;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <WorkspaceRuntimeProvider runtime={runtime}>
          <TrashList issues={issues} mayRestore={false} />
        </WorkspaceRuntimeProvider>,
      ),
    );
    const heights = () => [...host.querySelectorAll<HTMLElement>('[role="listitem"]')].map((el) => el.style.height);
    const total = () => host.querySelector<HTMLElement>('[role="list"]')!.style.height;
    expect(heights()).toEqual([`${ROW_PX}px`, `${ROW_PX}px`, `${ROW_PX}px`]);

    act(() => setCoarse(true));
    expect(heights()).toEqual([`${TOUCH_PX}px`, `${TOUCH_PX}px`, `${TOUCH_PX}px`]);
    expect(total()).toBe(`${3 * TOUCH_PX}px`);

    act(() => setCoarse(false));
    expect(heights()).toEqual([`${ROW_PX}px`, `${ROW_PX}px`, `${ROW_PX}px`]);
    act(() => root.unmount());
    host.remove();
  });
});
