import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installNavTiming, markNavEnd, markNavStart, NAV_START_TTL_MS, scheduleNavEnd } from "./nav-timing";

/** The animation frames requested so far; `frame()` runs them, as the browser's next frame would. */
let frames: FrameRequestCallback[] = [];
const frame = () => {
  const run = frames;
  frames = [];
  for (const cb of run) cb(performance.now());
};

const navs = () => performance.getEntriesByName("nav", "measure");
const marks = (name: string) => performance.getEntriesByName(name, "mark");

beforeEach(() => {
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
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
  it("measures from nav-start to the first frame after the destination's commit", () => {
    markNavStart();
    expect(marks("nav-start")).toHaveLength(1);
    scheduleNavEnd();
    // The commit alone ends nothing: the frame does.
    expect(navs()).toHaveLength(0);
    expect(frames).toHaveLength(1);
    frame();
    expect(navs()).toHaveLength(1);
    expect(navs()[0]!.duration).toBeGreaterThanOrEqual(0);
    // The marks go once measured, so the next navigation pairs its own.
    expect(marks("nav-start")).toHaveLength(0);
    expect(marks("nav-end")).toHaveLength(0);
  });

  it("measures nothing for a commit no click or key started (first load, a filter change)", () => {
    scheduleNavEnd();
    expect(frames).toHaveLength(0);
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

  it("drops a start older than the TTL (a press on a link that did not navigate)", () => {
    markNavStart();
    const started = marks("nav-start")[0]!.startTime;
    vi.spyOn(performance, "now").mockReturnValue(started + NAV_START_TTL_MS + 1);
    scheduleNavEnd();
    frame();
    expect(navs()).toHaveLength(0);
    expect(marks("nav-start")).toHaveLength(0);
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
});

describe("installNavTiming", () => {
  let uninstall: () => void;
  beforeEach(() => {
    document.body.innerHTML = `
      <a href="/w/acme/issues" id="link"><span id="inner">All issues</span></a>
      <a href="https://example.com/" id="external">Elsewhere</a>
      <a href="/w/acme/issues" target="_blank" id="blank">New tab</a>
      <button id="button">Menu</button>
      <input id="field" />`;
    uninstall = installNavTiming(document);
  });
  afterEach(() => uninstall());

  const el = (id: string) => document.getElementById(id)!;
  const press = (id: string, init: PointerEventInit = {}) =>
    el(id).dispatchEvent(new (globalThis.PointerEvent ?? MouseEvent)("pointerdown", { bubbles: true, button: 0, ...init }));
  const key = (id: string, k: string, init: KeyboardEventInit = {}) => el(id).dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: k, ...init }));

  it("marks nav-start on the primary pointerdown of an in-app link (or anything inside one)", () => {
    press("inner");
    expect(marks("nav-start")).toHaveLength(1);
  });

  it("does not mark a press that opens no page here: a button, another button, a modifier, another site, a new tab", () => {
    press("button");
    press("link", { button: 1 });
    press("link", { ctrlKey: true });
    press("link", { metaKey: true });
    press("link", { shiftKey: true });
    press("external");
    press("blank");
    expect(marks("nav-start")).toHaveLength(0);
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
