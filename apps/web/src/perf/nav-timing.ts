// Click to new page (Task 2.8; Global Constraints: no network request between a click and the new page). Every
// navigation is measured with the User Timing API: `nav-start` on the input that navigates (a link's pointerdown,
// Enter on a focused link, the keymap's Enter on the focused row, Esc back, the palette's Enter), at the event's own
// time; `nav-end` after the frame that draws the destination route's commit: from the commit's `useLayoutEffect`
// (router.tsx), a `requestAnimationFrame`, and from its callback a `MessageChannel` message, the first task after
// that frame. rAF callbacks run at the start of a frame's rendering, before its style, layout and paint; the
// message runs once they are done. So the measure covers the whole frame the user sees:
// `performance.measure("nav", "nav-start", "nav-end")`.
//
// The budgets (the user's rulings of 2026-12-14): a list page, or an issue opened from the palette, within 33 ms
// (p95); an issue page or the Inbox painted in the first frame after the click, no frame skipped. For the second,
// `nav-end` carries `detail.frames`: how many frames began between the click (or the key) and the frame that drew
// the destination, counted by a rAF ticker that runs while a navigation is pending; 1 is the first frame.
//
// A start that does not lead to a commit is cleared as soon as that is known (a press dragged off its link, a
// palette "go to" the page already shown), so it can never end on an unrelated commit. The e2e perf spec reads
// the measures; nothing here sends them anywhere.
import { useLayoutEffect } from "react";

const NAV_START = "nav-start";
const NAV_END = "nav-end";
const NAV = "nav";

/** A start still pending this long when a destination commits is dropped instead of measured. */
export const NAV_START_TTL_MS = 1000;

/** The pending start's time, until its destination's frame (or a newer start, or a non-navigation) takes it. */
let pending: number | null = null;
/** The start whose destination has committed and scheduled its `nav-end`. */
let ending: number | null = null;

/** Frames begun since the ticker started, and the count when the pending navigation's click (or key) came. */
let frames = 0;
let frameBase = 0;
let ticker: number | null = null;

/**
 * Counts frames while a navigation is pending: one rAF a frame, registered before any destination's own. It stops
 * once none is: ended, settled, or past the TTL. A start past the TTL is dropped here, so every start (a link's,
 * the keymap's Enter, Esc back, the Inbox's back) ends, settles or expires, and the ticker never runs on.
 */
function tick(): void {
  frames++;
  if (navigationPending()) {
    ticker = requestAnimationFrame(tick);
    return;
  }
  ticker = null;
  if (pending !== null) {
    pending = null;
    performance.clearMarks(NAV_START);
  }
}

/** The next task after the current one (a `MessageChannel` message: no timer clamping). */
function nextTask(done: () => void): void {
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    done();
  };
  channel.port2.postMessage(null);
}

/**
 * A navigation starts (a pointerdown or keydown that navigates). `at`: the input event's `timeStamp`, so a wait
 * before its handler ran is in the measure. A newer start replaces an older one. Returns the start.
 */
export function markNavStart(at?: number): number {
  performance.clearMarks(NAV_START);
  const now = performance.now();
  const startTime = at !== undefined && at >= 0 && at <= now ? at : now;
  pending = performance.mark(NAV_START, { startTime }).startTime;
  ending = null;
  frameBase = frames;
  // (Re)started here, so its rAF comes before the destination's in every frame from now on.
  if (ticker !== null) cancelAnimationFrame(ticker);
  ticker = requestAnimationFrame(tick);
  return pending;
}

/** The click (or key) that activates the pending start: frames are counted from here. */
function activate(start: number): void {
  if (pending === start) frameBase = frames;
}

/**
 * The input that marked `start` has run its course without starting a navigation (its link was not followed, the
 * page it opens is the one shown): `start` is dropped, unless a destination has already committed for it.
 */
export function settleNavStart(start: number): void {
  if (pending !== start || ending === start) return;
  pending = null;
  performance.clearMarks(NAV_START);
}

/** The navigation that `start` began has drawn its page, `frameCount` frames after its click: measures it. */
export function markNavEnd(start: number | null = pending, frameCount?: number): void {
  if (pending === null || start !== pending) return;
  pending = null;
  ending = null;
  performance.mark(NAV_END, frameCount === undefined ? undefined : { detail: { frames: frameCount } });
  performance.measure(NAV, NAV_START, NAV_END);
  performance.clearMarks(NAV_START);
  performance.clearMarks(NAV_END);
}

/** Whether a navigation has started and not drawn its page yet: background work waits for it to end. */
export function navigationPending(): boolean {
  return pending !== null && performance.now() - pending <= NAV_START_TTL_MS;
}

/** Runs `done` in the first task after the next frame's rendering (style, layout, paint). */
export function afterNextFrame(done: () => void): void {
  requestAnimationFrame(() => nextTask(done));
}

/**
 * Called from a destination route's `useLayoutEffect`, right after React's commit: `nav-end` once the next
 * frame, the one that draws the commit, has been rendered. Nothing when no navigation is pending (the first
 * load, a filter written to the URL).
 */
export function scheduleNavEnd(): void {
  if (pending === null) return;
  if (performance.now() - pending > NAV_START_TTL_MS) {
    pending = null;
    performance.clearMarks(NAV_START);
    return;
  }
  const start = pending;
  ending = start;
  requestAnimationFrame(() => {
    // The ticker's rAF for this frame ran first (it was registered earlier), so `frames` counts this frame.
    const frameCount = frames - frameBase;
    nextTask(() => markNavEnd(start, frameCount));
  });
}

/** A route's nav-end: on its commit, and again on each commit where `at` (its match: params, search) changed. */
export function useNavEnd(at: string): void {
  useLayoutEffect(() => scheduleNavEnd(), [at]);
}

/**
 * The in-app link an event lands in that opens another page: same origin, same tab, not a download, and not the
 * page already shown (which commits nothing).
 */
function appLink(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest<HTMLAnchorElement>("a[href]");
  if (link === null || link.origin !== location.origin || link.hasAttribute("download")) return null;
  if (link.href === location.href) return null;
  const opens = link.getAttribute("target");
  return opens === null || opens === "" || opens === "_self" ? link : null;
}

const modified = (e: MouseEvent | KeyboardEvent) => e.ctrlKey || e.metaKey || e.shiftKey || e.altKey;

/**
 * `nav-start` for every link: on the primary button's pointerdown, and on the Enter that opens a focused link.
 * Frames count from the link's click. Once the input has run its course (the task after the pointerup or the
 * key), a start whose navigation never began (the press was dragged off the link, the click was cancelled) is
 * dropped. Capture phase, so it runs before any handler can stop the event. Returns the function that removes it.
 */
export function installNavTiming(doc: Document = document): () => void {
  /** The start a link press made, and the URL when it was made. */
  let press: { start: number; href: string } | null = null;
  /** After the input's own task (its click and the router's history update): no new URL, no navigation. */
  const settleLater = () => {
    const made = press;
    if (made === null) return;
    // `press` stays set for the click that follows the pointerup in the same task.
    setTimeout(() => {
      if (press === made) press = null;
      if (location.href === made.href) settleNavStart(made.start);
    }, 0);
  };
  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 0 && !modified(e) && appLink(e.target) !== null) press = { start: markNavStart(e.timeStamp), href: location.href };
  };
  const onClick = (e: MouseEvent) => {
    if (press !== null && appLink(e.target) !== null) activate(press.start);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || modified(e) || e.isComposing || appLink(e.target) === null) return;
    press = { start: markNavStart(e.timeStamp), href: location.href };
    settleLater();
  };
  doc.addEventListener("pointerdown", onPointerDown, { capture: true });
  doc.addEventListener("click", onClick, { capture: true });
  doc.addEventListener("pointerup", settleLater, { capture: true });
  doc.addEventListener("pointercancel", settleLater, { capture: true });
  doc.addEventListener("keydown", onKeyDown, { capture: true });
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
    doc.removeEventListener("click", onClick, { capture: true });
    doc.removeEventListener("pointerup", settleLater, { capture: true });
    doc.removeEventListener("pointercancel", settleLater, { capture: true });
    doc.removeEventListener("keydown", onKeyDown, { capture: true });
  };
}
