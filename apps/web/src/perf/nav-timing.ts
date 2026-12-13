// Click to new page (Task 2.8; Global Constraints: 16 ms, one frame, no network request). Every navigation
// is measured with the User Timing API: `nav-start` on the pointerdown of a link (the list's rows and the
// board's cards are links) or on the keydown that navigates (Enter on a focused link, the keymap's Enter on
// the focused row, Esc back, the palette's Enter); `nav-end` at the first animation frame after the
// destination route's commit, scheduled from its `useLayoutEffect` (router.tsx). So the measure covers the
// frame the new page is drawn in, not only React's commit: `performance.measure("nav", "nav-start", "nav-end")`.
// The e2e perf spec reads the measures; nothing here sends them anywhere.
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

/**
 * Called from a destination route's `useLayoutEffect`, right after React's commit: `nav-end` at the first
 * animation frame from here, which is the frame that draws the commit. Nothing when no navigation is
 * pending (the first load, a filter written to the URL).
 */
export function scheduleNavEnd(): void {
  if (pending === null) return;
  if (performance.now() - pending > NAV_START_TTL_MS) {
    pending = null;
    performance.clearMarks(NAV_START);
    return;
  }
  const start = pending;
  requestAnimationFrame(() => markNavEnd(start));
}

/** A route's nav-end: on its commit, and again on each commit where `at` (its match: params, search) changed. */
export function useNavEnd(at: string): void {
  useLayoutEffect(() => scheduleNavEnd(), [at]);
}

/** The in-app link an event lands in: same origin, same tab, not a download. */
function appLink(target: EventTarget | null): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const link = target.closest<HTMLAnchorElement>("a[href]");
  if (link === null || link.origin !== location.origin || link.hasAttribute("download")) return null;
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
