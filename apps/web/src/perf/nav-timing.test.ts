import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installNavTiming, markNavEnd, markNavStart, NAV_START_TTL_MS, navigationPending, scheduleNavEnd, settleNavStart } from "./nav-timing";

/** The animation frames requested so far (by handle), and the tasks posted (MessageChannel) meanwhile. */
let frames = new Map<number, FrameRequestCallback>();
let nextHandle = 1;
let tasks: (() => void)[] = [];
/** The browser's next frame: its rAF callbacks in order, its rendering, then the tasks queued after it. */
const frame = () => {
  const run = [...frames.values()];
  frames = new Map();
  for (const cb of run) cb(performance.now());
  const after = tasks;
  tasks = [];
  for (const task of after) task();
};

/** A MessageChannel whose messages become tasks that `frame()` runs after the frame. */
class FakeChannel {
  port1: { onmessage: (() => void) | null; close: () => void } = { onmessage: null, close: () => {} };
  port2 = { postMessage: () => tasks.push(() => this.port1.onmessage?.()) };
}

const navs = () => performance.getEntriesByName("nav", "measure");
const marks = (name: string) => performance.getEntriesByName(name, "mark");
/** The frame counts of the `nav-end` marks made (read through a spy: the marks are cleared once measured). */
let endFrames: (number | undefined)[] = [];

beforeEach(() => {
  frames = new Map();
  tasks = [];
  endFrames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    const handle = nextHandle++;
    frames.set(handle, cb);
    return handle;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => frames.delete(handle));
  vi.stubGlobal("MessageChannel", FakeChannel);
  const mark = performance.mark.bind(performance);
  vi.spyOn(performance, "mark").mockImplementation((name: string, options?: PerformanceMarkOptions) => {
    if (name === "nav-end") endFrames.push((options?.detail as { frames?: number } | undefined)?.frames);
    return mark(name, options);
  });
  performance.clearMarks();
  performance.clearMeasures();
});

afterEach(() => {
  // Ends any start a test left pending, so it cannot pair with the next test's end.
  markNavEnd();
  performance.clearMarks();
  performance.clearMeasures();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("nav timing", () => {
  it("measures from nav-start to the task after the frame that draws the destination's commit", () => {
    markNavStart();
    expect(marks("nav-start")).toHaveLength(1);
    scheduleNavEnd();
    // The commit alone ends nothing, nor does the frame's rAF: the first task after the frame does.
    expect(navs()).toHaveLength(0);
    frame();
    expect(navs()).toHaveLength(1);
    expect(navs()[0]!.duration).toBeGreaterThanOrEqual(0);
    // The marks go once measured, so the next navigation pairs its own.
    expect(marks("nav-start")).toHaveLength(0);
    expect(marks("nav-end")).toHaveLength(0);
  });

  it("counts the frames from the start to the frame that drew the destination: 1 when no frame is skipped", () => {
    markNavStart();
    scheduleNavEnd(); // committed before the first frame
    frame();
    expect(endFrames).toEqual([1]);

    markNavStart();
    frame(); // a frame goes by before the commit
    scheduleNavEnd();
    frame();
    expect(endFrames).toEqual([1, 2]);
  });

  it("starts at the input event's time when given one", () => {
    const at = performance.now() - 5;
    markNavStart(at);
    expect(marks("nav-start")[0]!.startTime).toBe(at);
    // A time from another clock (a future one) is not used.
    markNavStart(performance.now() + 1e9);
    expect(marks("nav-start")[0]!.startTime).toBeLessThanOrEqual(performance.now());
  });

  it("measures nothing for a commit no click or key started (first load, a filter change)", () => {
    scheduleNavEnd();
    frame();
    markNavEnd();
    expect(navs()).toHaveLength(0);
  });

  it("measures one navigation once, however many commits schedule its end", () => {
    markNavStart();
    scheduleNavEnd();
    scheduleNavEnd();
    frame();
    scheduleNavEnd();
    frame();
    expect(navs()).toHaveLength(1);
  });

  it("drops a start older than the TTL (a press that never navigated)", () => {
    markNavStart();
    const started = marks("nav-start")[0]!.startTime;
    vi.spyOn(performance, "now").mockReturnValue(started + NAV_START_TTL_MS + 1);
    scheduleNavEnd();
    frame();
    expect(navs()).toHaveLength(0);
    expect(marks("nav-start")).toHaveLength(0);
  });

  it("the frame ticker stops once the start is past the TTL with no commit, and drops the start", () => {
    markNavStart(); // the keymap's Enter or Esc back that never commits
    frame();
    expect(frames.size).toBe(1); // still pending: the ticker asked for the next frame
    const started = marks("nav-start")[0]!.startTime;
    vi.spyOn(performance, "now").mockReturnValue(started + NAV_START_TTL_MS + 1);
    frame();
    expect(frames.size).toBe(0); // no frame requested any more
    expect(navigationPending()).toBe(false);
    expect(marks("nav-start")).toHaveLength(0);
    frame();
    expect(frames.size).toBe(0);
  });

  it("the frame ticker stops once the navigation has ended", () => {
    markNavStart();
    scheduleNavEnd();
    frame(); // the destination's frame: measured
    expect(navs()).toHaveLength(1);
    frame();
    expect(frames.size).toBe(0);
  });

  it("a new start before the frame leaves the end to its own commit", () => {
    markNavStart();
    scheduleNavEnd();
    markNavStart(); // another click before the frame
    frame();
    expect(navs()).toHaveLength(0);
    scheduleNavEnd();
    frame();
    expect(navs()).toHaveLength(1);
  });

  it("settling a start that committed nothing drops it; one that committed is kept", () => {
    const idle = markNavStart();
    expect(navigationPending()).toBe(true);
    settleNavStart(idle); // a palette "go to" the page already shown
    expect(navigationPending()).toBe(false);
    expect(marks("nav-start")).toHaveLength(0);
    scheduleNavEnd(); // a later, unrelated commit (a filter change) ends nothing
    frame();
    expect(navs()).toHaveLength(0);

    const real = markNavStart();
    scheduleNavEnd(); // its destination committed
    settleNavStart(real);
    frame();
    expect(navs()).toHaveLength(1);
  });
});

describe("installNavTiming", () => {
  let uninstall: () => void;
  beforeEach(() => {
    document.body.innerHTML = `
      <a href="/w/acme/issues" id="link"><span id="inner">All issues</span></a>
      <a href="https://example.com/" id="external">Elsewhere</a>
      <a href="/w/acme/issues" target="_blank" id="blank">New tab</a>
      <a href="${location.href}" id="here">This page</a>
      <button id="button">Menu</button>
      <input id="field" />`;
    uninstall = installNavTiming(document);
  });
  afterEach(() => uninstall());

  const el = (id: string) => document.getElementById(id)!;
  const press = (id: string, init: PointerEventInit = {}) =>
    el(id).dispatchEvent(new (globalThis.PointerEvent ?? MouseEvent)("pointerdown", { bubbles: true, button: 0, ...init }));
  const release = (id: string) => el(id).dispatchEvent(new (globalThis.PointerEvent ?? MouseEvent)("pointerup", { bubbles: true, button: 0 }));
  const key = (id: string, k: string, init: KeyboardEventInit = {}) => el(id).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: k, ...init }));
  const tasksRun = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("marks nav-start on the primary pointerdown of an in-app link (or anything inside one)", () => {
    press("inner");
    expect(marks("nav-start")).toHaveLength(1);
  });

  it("does not mark a press that opens no page here: a button, another button, a modifier, another site, a new tab, this page", () => {
    press("button");
    press("here");
    press("link", { button: 1 });
    press("link", { ctrlKey: true });
    press("link", { metaKey: true });
    press("link", { shiftKey: true });
    press("external");
    press("blank");
    expect(marks("nav-start")).toHaveLength(0);
  });

  it("drops the start of a press dragged off its link (no click, no navigation)", async () => {
    press("link");
    expect(navigationPending()).toBe(true);
    release("button"); // released elsewhere: no click, the URL never changes
    await tasksRun();
    expect(navigationPending()).toBe(false);
    expect(marks("nav-start")).toHaveLength(0);
  });

  it("keeps the start of a press whose click changed the URL", async () => {
    const before = location.href;
    press("link");
    release("link");
    history.pushState(null, "", "/w/acme/issues"); // what the router does for the click
    await tasksRun();
    expect(navigationPending()).toBe(true);
    history.pushState(null, "", before);
  });

  it("marks nav-start on the Enter that opens a focused link, not on other keys or fields", () => {
    key("field", "Enter");
    key("link", "j");
    key("link", "Enter", { ctrlKey: true });
    expect(marks("nav-start")).toHaveLength(0);
    key("link", "Enter");
    expect(marks("nav-start")).toHaveLength(1);
  });

  it("stops marking once removed", () => {
    uninstall();
    press("link");
    key("link", "Enter");
    expect(marks("nav-start")).toHaveLength(0);
    uninstall = () => {};
  });
});
