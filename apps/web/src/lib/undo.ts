/**
 * How long an Undo toast stays (UI layout spec §6): "Attachment removed · Undo", "Moved WEB-7 to Trash · Undo",
 * "Archived WEB-7 · Undo". One window for every undoable change.
 */
export const UNDO_MS = 5_000;

/** Sonner's toast list. */
const TOASTER = "[data-sonner-toaster]";
/** While a window is paused, how often it looks again (a toast removed under the pointer or focus fires no event). */
const RECHECK_MS = 250;

const inToaster = (target: EventTarget | null): target is Element => target instanceof Element && target.closest(TOASTER) !== null;

/** The toast element the pointer is over, if any. */
let hoverTarget: Element | null = null;
/** Each running `undoTimer`'s update, called when the hover or focus may have changed. */
const holders = new Set<() => void>();
let listening = false;

/** Whether the toasts are hovered or hold the focus. */
const held = () => (hoverTarget?.isConnected ?? false) || (typeof document !== "undefined" && inToaster(document.activeElement));

const updateAll = () => {
  for (const update of [...holders]) update();
};

function listen(): void {
  if (listening || typeof document === "undefined") return;
  listening = true;
  // `pointerover` fires on each element the pointer enters, so the last one says where it is; leaving the
  // window fires a `pointerout` with no related target.
  document.addEventListener(
    "pointerover",
    (e) => {
      hoverTarget = inToaster(e.target) ? e.target : null;
      updateAll();
    },
    true,
  );
  document.addEventListener(
    "pointerout",
    (e) => {
      if (e.relatedTarget !== null) return;
      hoverTarget = null;
      updateAll();
    },
    true,
  );
  // `document.activeElement` is already the new focus at `focusin`, and the body at `focusout`.
  document.addEventListener("focusin", updateAll, true);
  document.addEventListener("focusout", updateAll, true);
}

/**
 * Runs `fn` once an Undo window of `ms` has passed, counting only the time the toasts are neither hovered nor
 * focused (WCAG 2.2.1: a pointer resting on the toast, or a keyboard user on its Undo, stops the clock).
 * Sonner pauses its own timer on hover only, so an Undo toast is shown with `duration: Infinity` and
 * dismissed by the caller when this runs.
 */
export function undoTimer(ms: number, fn: () => void): { cancel(): void } {
  listen();
  let remaining = ms;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let recheck: ReturnType<typeof setTimeout> | null = null;
  const update = () => {
    if (recheck !== null) clearTimeout(recheck);
    recheck = null;
    if (held()) {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
        remaining -= Date.now() - startedAt;
      }
      recheck = setTimeout(update, RECHECK_MS);
    } else if (timer === null) {
      startedAt = Date.now();
      timer = setTimeout(() => {
        holders.delete(update);
        fn();
      }, Math.max(0, remaining));
    }
  };
  holders.add(update);
  update();
  return {
    cancel: () => {
      holders.delete(update);
      if (timer !== null) clearTimeout(timer);
      if (recheck !== null) clearTimeout(recheck);
      timer = recheck = null;
    },
  };
}
