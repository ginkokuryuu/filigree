import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { IssueView } from "@/store/workspace-store";
import { IssueLink } from "./issue-row";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

const issue = { id: "i1", key: "WEB-7" } as IssueView;

/** A list page with one row link, and the issue page it opens. */
async function mount() {
  const blurs: string[] = [];
  const rootRoute = createRootRoute({ component: Outlet });
  const list = createRoute({
    getParentRoute: () => rootRoute,
    path: "/w/$slug/issues",
    component: () => (
      <IssueLink slug="acme" issue={issue} onBlur={() => blurs.push("blur while the list was shown")}>
        Fix the thing
      </IssueLink>
    ),
  });
  const page = createRoute({ getParentRoute: () => rootRoute, path: "/w/$slug/issue/$key", component: () => <h1>WEB-7</h1> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([list, page]),
    history: createMemoryHistory({ initialEntries: ["/w/acme/issues"] }),
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanups.push(() => {
    act(() => root.unmount());
    host.remove();
  });
  await act(async () => {
    root.render(<RouterProvider router={router} />);
    await router.load();
  });
  return { host, router, blurs };
}

describe("IssueLink", () => {
  it("lets go of the focus before the issue page renders, so the focus ends on the body as before", async () => {
    const { host, router, blurs } = await mount();
    const link = host.querySelector("a")!;
    link.focus();
    expect(document.activeElement).toBe(link);
    await act(async () => {
      link.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(router.state.location.pathname).toBe("/w/acme/issue/WEB-7"));
    expect(host.querySelector("h1")?.textContent).toBe("WEB-7");
    expect(document.activeElement).toBe(document.body);
    // The blur reached the list while it was still mounted (removal would also fire it, inside the commit).
    expect(blurs).toEqual(["blur while the list was shown"]);
  });

  it("leaves the focus alone on a click it does not handle (a modified click is the browser's)", async () => {
    const { host, router } = await mount();
    const link = host.querySelector("a")!;
    link.focus();
    link.addEventListener("click", (e) => e.preventDefault());
    act(() => link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true })));
    expect(document.activeElement).toBe(link);
    expect(router.state.location.pathname).toBe("/w/acme/issues");
  });
});
