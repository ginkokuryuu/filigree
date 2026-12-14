import { autorun, observable, runInAction } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MESSAGE_MAX_CHARS,
  REPORT_BODY_MAX_BYTES,
  REPORTS_PER_MINUTE,
  installErrorReporting,
  reportCaughtError,
  reportClientError,
  routePattern,
  type ClientErrorReport,
} from "./report-errors";

let uninstall: (() => void) | null = null;

afterEach(() => {
  uninstall?.();
  uninstall = null;
  vi.restoreAllMocks();
});

/** Installs the reporter on a fresh event target, with a clock the test moves. Returns what it sent. */
function install(route = "/w/$slug/issues") {
  const target = new EventTarget();
  const sent: ClientErrorReport[] = [];
  const bodies: string[] = [];
  let now = 1_000_000;
  uninstall = installErrorReporting({
    target,
    origin: "https://filigree.test",
    route: () => route,
    release: "rel-1",
    now: () => now,
    send: (body) => {
      bodies.push(body);
      sent.push(JSON.parse(body) as ClientErrorReport);
      return Promise.resolve();
    },
  });
  return { target, sent, bodies, advance: (ms: number) => (now += ms) };
}

function errorEvent(error: unknown, extra: { message?: string; filename?: string } = {}): Event {
  const event = new Event("error");
  Object.assign(event, { error, message: extra.message ?? (error instanceof Error ? error.message : ""), filename: extra.filename ?? "https://filigree.test/assets/index.js" });
  return event;
}

function rejection(reason: unknown): Event {
  const event = new Event("unhandledrejection");
  Object.assign(event, { reason });
  return event;
}

describe("client error reporting", () => {
  it("sends uncaught errors and unhandled rejections with the route pattern and release", () => {
    const { target, sent } = install();
    const error = new TypeError("x is undefined");
    error.stack = "TypeError: x is undefined\n    at render (https://filigree.test/assets/index-abc.js:1:200)\n    at go (https://filigree.test/assets/index-abc.js:2:3)";
    target.dispatchEvent(errorEvent(error));
    target.dispatchEvent(rejection(new Error("fetch failed")));
    target.dispatchEvent(rejection("plain reason"));
    expect(sent).toEqual([
      {
        message: "TypeError: x is undefined",
        stack: "    at render (https://filigree.test/assets/index-abc.js:1:200)\n    at go (https://filigree.test/assets/index-abc.js:2:3)",
        route: "/w/$slug/issues",
        release: "rel-1",
      },
      expect.objectContaining({ message: "Error: fetch failed", route: "/w/$slug/issues", release: "rel-1" }),
      { message: "Unhandled rejection: plain reason", route: "/w/$slug/issues", release: "rel-1" },
    ]);
  });

  it("truncates the message, sends only the stack's frames and stays under 8 KB", () => {
    const { target, sent, bodies } = install();
    const secret = "Issue title the user typed ".repeat(40);
    const error = new Error(secret);
    error.stack = `Error: ${secret}\n${"    at f (https://filigree.test/assets/a.js:1:1)\n".repeat(400)}`;
    target.dispatchEvent(errorEvent(error));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.message).toBe(`Error: ${secret}`.slice(0, MESSAGE_MAX_CHARS));
    // The stack's first line repeats the whole message; only frames are sent.
    expect(sent[0]!.stack).not.toContain("Issue title");
    expect(new TextEncoder().encode(bodies[0]).byteLength).toBeLessThanOrEqual(REPORT_BODY_MAX_BYTES);
  });

  it("sends no line of a multi-line message as a frame", () => {
    const { target, sent } = install();
    const lines = ["Saving failed", "at the office: Ana's notes", "meet@cafe:10:30", "  at home"];
    const error = new Error(lines.join("\n"));
    const frames = [
      "    at save (https://filigree.test/assets/index.js:3:7)",
      "    at https://filigree.test/assets/index.js:9:1",
      "flush@https://filigree.test/assets/index.js:4:2",
    ];
    error.stack = [`Error: ${lines[0]}`, ...lines.slice(1), ...frames].join("\n");
    target.dispatchEvent(errorEvent(error));
    expect(sent[0]!.stack).toBe(frames.join("\n"));
  });

  it("drops browser noise: ResizeObserver loops, opaque cross-origin errors and other origins' scripts", () => {
    const { target, sent } = install();
    target.dispatchEvent(errorEvent(null, { message: "ResizeObserver loop completed with undelivered notifications." }));
    target.dispatchEvent(errorEvent(null, { message: "Script error.", filename: "" }));
    target.dispatchEvent(errorEvent(new Error("from an extension"), { filename: "chrome-extension://abc/content.js" }));
    expect(sent).toEqual([]);
  });

  it(`sends at most ${REPORTS_PER_MINUTE} a minute, and the same message once a minute`, () => {
    const { target, sent, advance } = install();
    target.dispatchEvent(rejection(new Error("same")));
    target.dispatchEvent(rejection(new Error("same")));
    expect(sent).toHaveLength(1);
    for (let i = 0; i < 20; i++) target.dispatchEvent(rejection(new Error(`e${i}`)));
    expect(sent).toHaveLength(REPORTS_PER_MINUTE);
    advance(60_001);
    target.dispatchEvent(rejection(new Error("same")));
    expect(sent).toHaveLength(REPORTS_PER_MINUTE + 1);
  });

  it("reportClientError sends nothing until reporting is installed", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    reportClientError("local store write failed (rows): QuotaExceededError");
    expect(fetchSpy).not.toHaveBeenCalled();
    const { sent } = install("/w/$slug/issues/$key");
    reportClientError("local store write failed (rows): QuotaExceededError");
    expect(sent).toEqual([{ message: "local store write failed (rows): QuotaExceededError", route: "/w/$slug/issues/$key", release: "rel-1" }]);
  });

  it("a failed send is swallowed, never reported again", async () => {
    const target = new EventTarget();
    const send = vi.fn(() => Promise.reject(new Error("offline")));
    uninstall = installErrorReporting({ target, origin: "https://filigree.test", route: () => "/", release: "r", send });
    target.dispatchEvent(rejection(new Error("boom")));
    await Promise.resolve();
    await Promise.resolve();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("caught errors", () => {
  it("an error thrown in a MobX reaction is reported (MobX would only log it)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { sent } = install();
    const box = observable.box(0);
    const dispose = autorun(() => {
      if (box.get() > 0) throw new RangeError("reaction broke");
    });
    runInAction(() => box.set(1));
    dispose();
    expect(sent.map((r) => r.message)).toEqual(["RangeError: reaction broke"]);
  });

  it("reportCaughtError sends each error object once", () => {
    const { sent } = install();
    const e = new Error("seen twice");
    reportCaughtError(e);
    reportCaughtError(e);
    expect(sent).toHaveLength(1);
  });
});

describe("routePattern", () => {
  it("is the leaf route's pattern, never the URL: an invite token is not sent", async () => {
    const { router } = await import("@/router");
    const pattern = routePattern(router.matchRoutes("/invite/s3cr3t-token-value"));
    expect(pattern).toBe("/invite/$token");
    expect(routePattern(router.matchRoutes("/w/acme/issues/WEB-12"))).not.toContain("acme");
    expect(routePattern([])).toBe("unknown");
  });
});
