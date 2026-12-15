// The one keymap (UI layout spec §6, Task 2.7): every keyboard shortcut of the signed-in app, in one table
// and behind one `keydown` listener on the window. `KEYMAP` is also what the shortcut list (`?`) shows.
//
// Rules for every binding: a key is ignored while focus is in a text field (so typing "c" types a "c"),
// while a dialog, menu or listbox is open (the overlay owns its keys: arrows move its items, Esc closes it),
// while an IME composes, and when something already handled it (`defaultPrevented`). The one exception is
// Mod+K, a chord that types nothing: it opens the palette from a text field too.
//
// Single-key shortcuts (one printable character, no Ctrl, ⌘ or Alt: C, /, ?, J, K, X, S, P, A, L, E) can be
// turned off per user on this device (Settings → Profile; WCAG 2.1.4), for speech input and for anyone who
// triggers them by accident. Mod+K, Enter, Esc and the Alt moves keep working.
//
// What a key does: a page can register a layer of handlers (`useShortcutLayer`) for the keys it owns (the
// filter box's `/`, the Inbox's J/K/E/Esc, the board's Alt moves, the issue page's Esc); the topmost layer
// with a handler that takes the key wins. Otherwise the built-in behaviour runs: J/K/X/Enter/Esc drive the
// active list or board selection (Task 2.5's `Selection`), S/P/A/L pick on the focused issue, and
// Mod+K, C and ? reach the shell's `KeymapGlobals`.
//
// The guard's idea (ignore keys in fields and in open dialogs) follows bolt-issues (MIT); no code is ported.
import { observable, runInAction } from "mobx";
import { useEffect, useRef } from "react";
import { activeSelection } from "@/lib/selection";
import { markNavStart } from "@/perf/nav-timing";

export type ShortcutAction =
  | "palette"
  | "help"
  | "create"
  | "search"
  | "next"
  | "previous"
  | "select"
  | "open"
  | "back"
  | "status"
  | "priority"
  | "assign"
  | "labels"
  | "markRead"
  | "moveTop"
  | "moveUp"
  | "moveDown"
  | "moveBottom";

/** The shortcut list's sections, in order. */
export const SHORTCUT_AREAS = ["Anywhere", "Lists and board", "Focused issue", "Inbox", "Board in manual order"] as const;
export type ShortcutArea = (typeof SHORTCUT_AREAS)[number];

/** A field S, P, A or L opens a picker for. */
export type PickerField = "status" | "priority" | "assignee" | "labels";

export interface Binding {
  action: ShortcutAction;
  /** `KeyboardEvent.key`, lower case: a letter, a symbol (`/`, `?`) or a named key (`enter`, `arrowup`). */
  key: string;
  /** Ctrl, or ⌘ on Apple platforms. */
  mod?: true;
  alt?: true;
  /** Also while focus is in a text field: only for a chord that types nothing. */
  inFields?: true;
  /** What it does, in the shortcut list and the palette. */
  label: string;
  area: ShortcutArea;
}

/** Every shortcut, in the order the shortcut list shows them. */
export const KEYMAP: readonly Binding[] = [
  { action: "palette", key: "k", mod: true, inFields: true, label: "Open the command palette", area: "Anywhere" },
  { action: "create", key: "c", label: "New issue", area: "Anywhere" },
  { action: "search", key: "/", label: "Filter the list", area: "Anywhere" },
  { action: "help", key: "?", label: "Show keyboard shortcuts", area: "Anywhere" },
  { action: "next", key: "j", label: "Move down", area: "Lists and board" },
  { action: "previous", key: "k", label: "Move up", area: "Lists and board" },
  { action: "select", key: "x", label: "Select or deselect", area: "Lists and board" },
  { action: "open", key: "enter", label: "Open the issue", area: "Lists and board" },
  { action: "back", key: "escape", label: "Clear the selection, or go back", area: "Lists and board" },
  { action: "status", key: "s", label: "Change status", area: "Focused issue" },
  { action: "priority", key: "p", label: "Change priority", area: "Focused issue" },
  { action: "assign", key: "a", label: "Assign", area: "Focused issue" },
  { action: "labels", key: "l", label: "Change labels", area: "Focused issue" },
  { action: "markRead", key: "e", label: "Mark read", area: "Inbox" },
  { action: "moveTop", key: "home", alt: true, label: "Move to top", area: "Board in manual order" },
  { action: "moveUp", key: "arrowup", alt: true, label: "Move up", area: "Board in manual order" },
  { action: "moveDown", key: "arrowdown", alt: true, label: "Move down", area: "Board in manual order" },
  { action: "moveBottom", key: "end", alt: true, label: "Move to bottom", area: "Board in manual order" },
];

const PICK: Partial<Record<ShortcutAction, PickerField>> = { status: "status", priority: "priority", assign: "assignee", labels: "labels" };

/** Apple platforms show ⌘ for Mod; the others Ctrl. */
export function isApple(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
}

const NAMED: Record<string, string> = { enter: "Enter", escape: "Esc", arrowup: "↑", arrowdown: "↓", home: "Home", end: "End" };

/** The keys of a binding as they are written on the keyboard: `["Ctrl", "K"]`, `["Alt", "↑"]`, `["?"]`. */
export function bindingKeys(binding: Binding): string[] {
  const keys: string[] = [];
  if (binding.mod) keys.push(isApple() ? "⌘" : "Ctrl");
  if (binding.alt) keys.push(isApple() ? "⌥" : "Alt");
  keys.push(NAMED[binding.key] ?? binding.key.toUpperCase());
  return keys;
}

/** The keys of an action, for a hint beside a menu item or a palette row; none for a single key turned off. */
export function keysOf(action: ShortcutAction): string[] {
  const binding = KEYMAP.find((b) => b.action === action);
  if (binding === undefined || (isSingleKey(binding) && !singleKeyShortcutsOn())) return [];
  return bindingKeys(binding);
}

/** One printable character with no Ctrl, ⌘ or Alt: what WCAG 2.1.4 lets a user turn off. */
export function isSingleKey(binding: Binding): boolean {
  return !binding.mod && !binding.alt && binding.key.length === 1;
}

// --- the single-key preference (per user, on this device) ---

/** The signed-in user whose preference applies; the shell sets it. */
let shortcutUser: string | null = null;
/** Bumped on each change, so observers of `singleKeyShortcutsOn` re-render. */
const prefsVersion = observable.box(0);
/** What was set in this tab, for a browser whose storage refuses (private mode, blocked site data). */
const prefsMemory = new Map<string, boolean>();
const prefKey = (userId: string) => `filigree:single-key-shortcuts:${userId}`;

export function setShortcutUser(userId: string | null): void {
  shortcutUser = userId;
}

/** Whether single-key shortcuts are on for the user (default on). */
export function singleKeyShortcutsOn(userId: string | null = shortcutUser): boolean {
  prefsVersion.get();
  if (userId === null) return true;
  const set = prefsMemory.get(userId);
  if (set !== undefined) return set;
  try {
    return localStorage.getItem(prefKey(userId)) !== "off";
  } catch {
    return true;
  }
}

export function setSingleKeyShortcuts(on: boolean, userId: string | null = shortcutUser): void {
  if (userId === null) return;
  prefsMemory.set(userId, on);
  try {
    if (on) localStorage.removeItem(prefKey(userId));
    else localStorage.setItem(prefKey(userId), "off");
  } catch {
    // Kept for this tab only (prefsMemory).
  }
  runInAction(() => prefsVersion.set(prefsVersion.get() + 1));
}

type KeyLike = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

/**
 * The binding a key press means, if any. Modifiers must match exactly (Mod is ⌘ on Apple platforms, Ctrl
 * elsewhere, so a Mac's Ctrl+K stays the text field's "delete to the end of the line"); a symbol matches the
 * character it types.
 */
export function matchBinding(e: KeyLike, apple: boolean = isApple()): Binding | undefined {
  let key = e.key.toLowerCase();
  // A letter key on a non-Latin layout (J on a Russian one types "о"): its physical key.
  const letter = /^[a-z]$/.test(key);
  if (!letter && key.length === 1 && /^Key[A-Z]$/.test(e.code)) key = e.code.slice(3).toLowerCase();
  const symbol = key.length === 1 && !/^[a-z0-9]$/.test(key);
  const mod = apple ? e.metaKey : e.ctrlKey;
  // The other one (Ctrl on a Mac, the Windows key elsewhere) belongs to the system.
  if (apple ? e.ctrlKey : e.metaKey) return undefined;
  return KEYMAP.find(
    (b) =>
      b.key === key &&
      (b.mod ?? false) === mod &&
      (b.alt ?? false) === e.altKey &&
      // `?` is Shift+/ on one layout and its own key on another: a symbol is matched by what it types.
      (symbol || !e.shiftKey),
  );
}

const TEXT_INPUTS = new Set(["", "text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"]);

/** True when a key press is typing into a field (so single-key shortcuts stay off). */
export function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target.closest("[contenteditable=''], [contenteditable=true]") !== null) return true;
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return true;
  if (target instanceof HTMLInputElement) return TEXT_INPUTS.has(target.type);
  // A combobox or text box that is not a native field (CodeMirror's editor, from Phase 3).
  const role = target.getAttribute("role");
  return role === "textbox" || role === "combobox" || role === "searchbox";
}

/**
 * Whether a dialog, menu or listbox is open: it owns the keys until it closes. One marked `data-leaving` (with the
 * listbox inside it) does not: the
 * palette that opened a page is hidden in that page's frame and unmounts a frame later, and a key pressed meanwhile
 * (Mod+K again, S on the new issue) is the page's.
 */
export function overlayOpen(doc: Document = document): boolean {
  return doc.querySelector(":is([role=dialog], [role=alertdialog], [role=menu], [role=listbox]):not([data-leaving], [data-leaving] *)") !== null;
}

/** Whether the key press lands on an element that answers Enter itself (a link, a button, a checkbox). */
function interactive(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest("a[href], button, [role=button], [role=checkbox], [role=link], summary") !== null;
}

/** The shell's part: what the keymap reaches outside any page. */
export interface KeymapGlobals {
  openPalette(): void;
  openHelp(): void;
  createIssue(): void;
  openIssue(issueId: string): void;
  /**
   * S, P, A, L: opens the field's picker on the issue (its row, card or properties panel), or the palette's
   * page for that field when no picker for it is on screen. False when there is nothing to do.
   */
  pick(field: PickerField, issueId: string): boolean;
}

/** A page's handlers. A handler returns false when it does not take the key, so a lower layer may. */
export type ShortcutLayer = Partial<Record<ShortcutAction, (e: KeyboardEvent) => boolean | void>>;

const layers: ShortcutLayer[] = [];

/** Puts a layer on top; returns the function that removes it. */
export function pushLayer(layer: ShortcutLayer): () => void {
  layers.push(layer);
  return () => {
    const at = layers.lastIndexOf(layer);
    if (at >= 0) layers.splice(at, 1);
  };
}

/**
 * A page's layer while it is mounted. The handlers are read when a key is pressed, so they may close over
 * the latest render's values without re-registering.
 */
export function useShortcutLayer(handlers: ShortcutLayer): void {
  const current = useRef(handlers);
  current.current = handlers;
  useEffect(() => {
    const proxy: ShortcutLayer = {};
    for (const action of Object.keys(current.current) as ShortcutAction[]) {
      proxy[action] = (e) => {
        const handler = current.current[action];
        return handler === undefined ? false : handler(e);
      };
    }
    return pushLayer(proxy);
    // The actions a page handles are fixed for its lifetime; their handlers are read through the ref.
  }, []);
}

/** The issue page's (or the Inbox pane's) issue: what S/P/A/L change when no list row is focused. */
const pageIssues: string[] = [];

export function registerFocusedIssue(issueId: string): () => void {
  pageIssues.push(issueId);
  return () => {
    const at = pageIssues.lastIndexOf(issueId);
    if (at >= 0) pageIssues.splice(at, 1);
  };
}

/**
 * The issue S/P/A/L act on: the list's or board's focused one; else the one of the element holding the focus
 * (an Inbox row marks its issue with `data-shortcut-issue`); else the issue page's (or the Inbox pane's).
 */
export function focusedIssue(): string | null {
  const focused = activeSelection()?.focusedId;
  if (focused != null) return focused;
  const active = typeof document === "undefined" ? null : document.activeElement;
  const marked = active instanceof Element ? active.closest<HTMLElement>("[data-shortcut-issue]")?.dataset.shortcutIssue : undefined;
  return marked ?? pageIssues.at(-1) ?? null;
}

/** The built-in behaviour of an action, when no page layer took it. True when it did something. */
function builtIn(action: ShortcutAction, e: KeyboardEvent, globals: KeymapGlobals): boolean {
  const selection = activeSelection();
  switch (action) {
    case "palette":
      globals.openPalette();
      return true;
    case "help":
      globals.openHelp();
      return true;
    case "create":
      globals.createIssue();
      return true;
    case "next":
    case "previous":
      if (selection === null) return false;
      return selection.moveFocus(action === "next" ? 1 : -1) !== null;
    case "select":
      if (selection?.focusedId == null) return false;
      selection.toggle();
      return true;
    case "open": {
      // A focused link or button opens itself.
      if (interactive(e.target)) return false;
      const id = selection?.focusedId;
      if (id == null) return false;
      // The keydown that navigates starts the click-to-page measure (perf/nav-timing.ts).
      markNavStart(e.timeStamp);
      globals.openIssue(id);
      return true;
    }
    case "back":
      if (selection === null) return false;
      if (selection.size > 0) {
        selection.clear();
        return true;
      }
      if (selection.focusedId !== null) {
        selection.focus(null);
        // The focused row's or card's link lets go too, so its ring goes with the focus.
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest("[data-issue-id], [data-card-id]") !== null) active.blur();
        return true;
      }
      return false;
    default: {
      const field = PICK[action];
      const id = focusedIssue();
      if (field === undefined || id === null) return false;
      return globals.pick(field, id);
    }
  }
}

/** Handles one key press; true (and the default prevented) when a shortcut took it. */
export function handleKeydown(e: KeyboardEvent, globals: KeymapGlobals): boolean {
  if (e.defaultPrevented || e.isComposing) return false;
  const binding = matchBinding(e);
  if (binding === undefined) return false;
  if (isSingleKey(binding) && !singleKeyShortcutsOn()) return false;
  if (!binding.inFields && isTyping(e.target)) return false;
  if (overlayOpen()) return false;
  let done = false;
  for (let i = layers.length - 1; i >= 0 && !done; i--) {
    const handler = layers[i]![binding.action];
    if (handler !== undefined) done = handler(e) !== false;
  }
  if (!done) done = builtIn(binding.action, e, globals);
  if (done) e.preventDefault();
  return done;
}

/** Installs the keymap's one window listener; returns the function that removes it. */
export function installKeymap(globals: KeymapGlobals): () => void {
  const onKey = (e: KeyboardEvent) => void handleKeydown(e, globals);
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}

/** The shell's hook: the keymap, for as long as the shell is mounted. `globals` is read at each key press. */
export function useKeymap(globals: KeymapGlobals): void {
  const current = useRef(globals);
  current.current = globals;
  useEffect(
    () =>
      installKeymap({
        openPalette: () => current.current.openPalette(),
        openHelp: () => current.current.openHelp(),
        createIssue: () => current.current.createIssue(),
        openIssue: (id) => current.current.openIssue(id),
        pick: (field, id) => current.current.pick(field, id),
      }),
    [],
  );
}
