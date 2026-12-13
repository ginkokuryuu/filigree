// Click to new page (Task 2.8; Global Constraints: 16 ms, one frame, and no network request; two frames for a
// 10,000-issue list, by the user's ruling of 2026-12-14). Every navigation is measured with the User Timing API:
// `nav-start` on the pointerdown of a link (the list's rows and the board's cards are links) or on the keydown that
// navigates (Enter on a focused link, the keymap's Enter on the focused row, Esc back, the palette's Enter);
// `nav-end` after the frame that draws the destination route's commit: from the commit's `useLayoutEffect`
// (router.tsx), a `requestAnimationFrame`, and from its callback a `MessageChannel` message, the first task after
// that frame. rAF callbacks run at the start of a frame's rendering, before its style, layout and paint; the
// message runs once they are done (review fix round 1). So the measure covers the whole frame the user sees:
// `performance.measure("nav", "nav-start", "nav-end")`. The e2e perf spec reads the measures; nothing here sends
// them anywhere.
import { useLayoutEffect } from "react";

const NAV_START = "nav-start";
const NAV_END = "nav-end";
const NAV = "nav";

/**
 * A start this old when a destination commits belongs to a press that did not navigate (a link to the page
 * already shown, a press dragged off its link): it is dropped instead of measured.
 */
export const NAV_START_TTL_MS = 1000;

/** The pending start's time, until its destination's frame (or a newer start) takes it. */
let pending: number | null = null;

/** A navigation starts now (a pointerdown or keydown that navigates). A newer start replaces an older one. */
export function markNavStart(): void {
  performance.clearMarks(NAV_START);
  pending = performance.mark(NAV_START).startTime;
}

/** The navigation that `start` began has drawn its page: measures it, if it is still the pending one. */
export function markNavEnd(start: number | null = pending): void {
  if (pending === null || start !== pending) return;
  pending = null;
  performance.mark(NAV_END);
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
  requestAnimationFrame(() => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      done();
    };
    channel.port2.postMessage(null);
  });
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
  afterNextFrame(() => markNavEnd(start));
}

/** A route's nav-end: on its commit, and again on each commit where `at` (its match: params, search) changed. */
export function useNavEnd(at: string): void {
  useLayoutEffect(() => scheduleNavEnd(), [at]);
}

/**
 * The in-app link an event lands in that opens another page: same origin, same tab, not a download, and not the
 * page already shown (which commits nothing, and would leave a start for an unrelated commit to end).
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
 * `nav-start` for every link: on the primary button's pointerdown, and on the Enter that opens a focused
 * link. Capture phase, so it runs before any handler can stop the event. Returns the function that removes it.
 */
export function installNavTiming(doc: Document = document): () => void {
  const onPointerDown = (e: PointerEvent) => {
    if (e.button === 0 && !modified(e) && appLink(e.target) !== null) markNavStart();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && !modified(e) && !e.isComposing && appLink(e.target) !== null) markNavStart();
  };
  doc.addEventListener("pointerdown", onPointerDown, { capture: true });
  doc.addEventListener("keydown", onKeyDown, { capture: true });
  return () => {
    doc.removeEventListener("pointerdown", onPointerDown, { capture: true });
    doc.removeEventListener("keydown", onKeyDown, { capture: true });
  };
}
