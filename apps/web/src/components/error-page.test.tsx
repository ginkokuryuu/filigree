import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installErrorReporting, type ClientErrorReport } from "@/perf/report-errors";
import { rootErrorOptions, routerErrorOptions } from "./error-page";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.restoreAllMocks();
});

function Broken(): never {
  throw new TypeError("Cannot read properties of undefined (reading 'fromValue')");
}

describe("a page that crashes", () => {
  it("sends exactly one report and shows the error page, with Reload and no error text", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const sent: ClientErrorReport[] = [];
    cleanups.push(
      installErrorReporting({
        target: new EventTarget(),
        origin: "https://filigree.test",
        route: () => "/w/$slug/issue/$key",
        release: "rel-1",
        send: (body) => {
          sent.push(JSON.parse(body) as ClientErrorReport);
          return Promise.resolve();
        },
      }),
    );

    // Both the router's boundary and React's backstop see the error; it is still one report.
    const onCatch = vi.spyOn(routerErrorOptions, "defaultOnCatch");
    const onCaught = vi.spyOn(rootErrorOptions, "onCaughtError");
    const rootRoute = createRootRoute({ component: Outlet });
    const brokenRoute = createRoute({ getParentRoute: () => rootRoute, path: "/broken", component: Broken });
    const router = createRouter({
      routeTree: rootRoute.addChildren([brokenRoute]),
      history: createMemoryHistory({ initialEntries: ["/broken"] }),
      ...routerErrorOptions,
    });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host, rootErrorOptions);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });
    await act(async () => {
      root.render(<RouterProvider router={router} />);
      await router.load();
    });

    await vi.waitFor(() => expect(host.querySelector("h1")?.textContent).toBe("This page couldn't be shown"));
    expect(host.querySelector("button")?.textContent).toBe("Reload page");
    expect(host.textContent).not.toContain("fromValue");
    expect(onCatch).toHaveBeenCalled();
    expect(onCaught).toHaveBeenCalled();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      message: "TypeError: Cannot read properties of undefined (reading 'fromValue')",
      route: "/w/$slug/issue/$key",
      release: "rel-1",
    });
  });
});
