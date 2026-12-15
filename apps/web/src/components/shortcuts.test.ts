import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerSelection, Selection } from "@/lib/selection";
import {
  focusedIssue,
  installKeymap,
  keysOf,
  KEYMAP,
  matchBinding,
  pushLayer,
  registerFocusedIssue,
  setShortcutUser,
  setSingleKeyShortcuts,
  singleKeyShortcutsOn,
  type KeymapGlobals,
} from "./shortcuts";

const key = (key: string, init: Partial<KeyboardEventInit> = {}) => ({ key, code: "", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...init });

describe("matchBinding", () => {
  it("matches single letters with no modifier, whatever the case lock", () => {
    expect(matchBinding(key("j"))?.action).toBe("next");
    expect(matchBinding(key("J"))?.action).toBe("next");
    expect(matchBinding(key("j", { shiftKey: true }))).toBeUndefined();
    expect(matchBinding(key("j", { ctrlKey: true }))).toBeUndefined();
  });

  it("matches a letter by its physical key on a non-Latin layout", () => {
    expect(matchBinding(key("о", { code: "KeyJ" }))?.action).toBe("next");
  });

  it("matches Mod+K with Ctrl, or ⌘ on Apple platforms (where Ctrl+K stays the field's)", () => {
    expect(matchBinding(key("k", { ctrlKey: true }), false)?.action).toBe("palette");
    expect(matchBinding(key("k", { metaKey: true }), false)).toBeUndefined();
    expect(matchBinding(key("k", { metaKey: true }), true)?.action).toBe("palette");
    expect(matchBinding(key("k", { ctrlKey: true }), true)).toBeUndefined();
    expect(matchBinding(key("k", { ctrlKey: true, metaKey: true }), true)).toBeUndefined();
  });

  it("matches symbols by the character they type", () => {
    expect(matchBinding(key("?", { shiftKey: true }))?.action).toBe("help");
    expect(matchBinding(key("/"))?.action).toBe("search");
    expect(matchBinding(key("/", { shiftKey: true }))?.action).toBe("search");
  });

  it("matches the board's Alt moves and nothing for a bare arrow", () => {
    expect(matchBinding(key("ArrowUp", { altKey: true }))?.action).toBe("moveUp");
    expect(matchBinding(key("End", { altKey: true }))?.action).toBe("moveBottom");
    expect(matchBinding(key("ArrowUp"))).toBeUndefined();
  });

  it("lists every action the brief names, each once", () => {
    const actions = KEYMAP.map((b) => b.action);
    for (const a of ["palette", "create", "search", "next", "previous", "select", "open", "back", "assign", "status", "labels", "priority", "markRead", "help"]) {
      expect(actions.filter((x) => x === a)).toHaveLength(1);
    }
  });
});

describe("the keymap", () => {
  let globals: KeymapGlobals & { [k: string]: ReturnType<typeof vi.fn> };
  let uninstall: () => void;
  let cleanups: (() => void)[];

  const press = (target: Element, k: string, init: Partial<KeyboardEventInit> = {}) => {
    const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e.defaultPrevented;
  };

  beforeEach(() => {
    document.body.innerHTML = "";
    globals = { openPalette: vi.fn(), openHelp: vi.fn(), createIssue: vi.fn(), openIssue: vi.fn(), pick: vi.fn(() => true) };
    uninstall = installKeymap(globals);
    cleanups = [];
  });
  afterEach(() => {
    uninstall();
    for (const c of cleanups) c();
  });

  it("C creates an issue; typing c in a field types it", () => {
    expect(press(document.body, "c")).toBe(true);
    expect(globals.createIssue).toHaveBeenCalledTimes(1);
    const input = document.body.appendChild(document.createElement("input"));
    expect(press(input, "c")).toBe(false);
    const area = document.body.appendChild(document.createElement("textarea"));
    expect(press(area, "c")).toBe(false);
    expect(globals.createIssue).toHaveBeenCalledTimes(1);
  });

  it("Mod+K opens the palette from a text field too, but not over a dialog", () => {
    const input = document.body.appendChild(document.createElement("input"));
    expect(press(input, "k", { ctrlKey: true })).toBe(true);
    expect(globals.openPalette).toHaveBeenCalledTimes(1);
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("role", "dialog");
    expect(press(input, "k", { ctrlKey: true })).toBe(false);
    expect(globals.openPalette).toHaveBeenCalledTimes(1);
  });

  it("Mod+K opens a new palette while the palette that just opened a page is leaving (keyboard.spec flake)", () => {
    // The palette hides in the frame its page shows and unmounts a frame later: it no longer owns the keys.
    const leaving = document.body.appendChild(document.createElement("div"));
    leaving.setAttribute("role", "dialog");
    leaving.setAttribute("data-leaving", "");
    // Its results list is a listbox.
    leaving.appendChild(document.createElement("div")).setAttribute("role", "listbox");
    expect(press(document.body, "k", { ctrlKey: true })).toBe(true);
    expect(globals.openPalette).toHaveBeenCalledTimes(1);
  });

  it("keys are ignored while a menu is open", () => {
    const s = new Selection();
    s.setOrder(["a", "b"]);
    cleanups.push(registerSelection(s));
    const move = vi.fn(() => true);
    cleanups.push(pushLayer({ moveDown: move }));
    const menu = document.body.appendChild(document.createElement("div"));
    menu.setAttribute("role", "menu");
    const item = menu.appendChild(document.createElement("div"));
    expect(press(item, "j")).toBe(false);
    expect(press(item, "ArrowDown", { altKey: true })).toBe(false);
    expect(press(item, "c")).toBe(false);
    expect(s.focusedId).toBeNull();
    expect(move).not.toHaveBeenCalled();
    menu.remove();
    expect(press(document.body, "ArrowDown", { altKey: true })).toBe(true);
    expect(move).toHaveBeenCalledTimes(1);
  });

  it("J, K, X, Enter and Esc drive the active selection", () => {
    const s = new Selection();
    s.setOrder(["a", "b", "c"]);
    cleanups.push(registerSelection(s));
    press(document.body, "j");
    press(document.body, "j");
    expect(s.focusedId).toBe("b");
    press(document.body, "k");
    expect(s.focusedId).toBe("a");
    press(document.body, "x");
    expect(s.ids).toEqual(["a"]);
    expect(press(document.body, "Enter")).toBe(true);
    expect(globals.openIssue).toHaveBeenCalledWith("a");
    // Esc clears the selection first, then the focus; then it is not the keymap's.
    expect(press(document.body, "Escape")).toBe(true);
    expect(s.size).toBe(0);
    expect(s.focusedId).toBe("a");
    expect(press(document.body, "Escape")).toBe(true);
    expect(s.focusedId).toBeNull();
    expect(press(document.body, "Escape")).toBe(false);
  });

  it("Enter on a link or button is left to the element", () => {
    const s = new Selection();
    s.setOrder(["a"]);
    cleanups.push(registerSelection(s));
    s.moveFocus(1);
    const link = document.body.appendChild(document.createElement("a"));
    link.href = "#";
    expect(press(link, "Enter")).toBe(false);
    expect(globals.openIssue).not.toHaveBeenCalled();
  });

  it("S, P, A and L pick on the focused issue: the list's, else the issue page's", () => {
    expect(press(document.body, "s")).toBe(false);
    cleanups.push(registerFocusedIssue("page-issue"));
    expect(focusedIssue()).toBe("page-issue");
    press(document.body, "s");
    expect(globals.pick).toHaveBeenLastCalledWith("status", "page-issue");
    const s = new Selection();
    s.setOrder(["a"]);
    cleanups.push(registerSelection(s));
    s.moveFocus(1);
    press(document.body, "a");
    expect(globals.pick).toHaveBeenLastCalledWith("assignee", "a");
    press(document.body, "l");
    expect(globals.pick).toHaveBeenLastCalledWith("labels", "a");
    press(document.body, "p");
    expect(globals.pick).toHaveBeenLastCalledWith("priority", "a");
  });

  it("a page's layer takes its keys first, and gives them back when it leaves", () => {
    const next = vi.fn(() => true);
    const leave = pushLayer({ next });
    const s = new Selection();
    s.setOrder(["a"]);
    cleanups.push(registerSelection(s));
    press(document.body, "j");
    expect(next).toHaveBeenCalledTimes(1);
    expect(s.focusedId).toBeNull();
    leave();
    press(document.body, "j");
    expect(next).toHaveBeenCalledTimes(1);
    expect(s.focusedId).toBe("a");
  });

  it("a key no one handles is left alone", () => {
    // `/` with no search box on the page, E outside the Inbox.
    expect(press(document.body, "/")).toBe(false);
    expect(press(document.body, "e")).toBe(false);
  });

  it("with single-key shortcuts off, C, J and ? do nothing; Mod+K, Esc and the Alt moves still work", () => {
    // A storage of our own: this jsdom has no usable localStorage (Node's global shadows it).
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, v),
      removeItem: (k: string) => void stored.delete(k),
    });
    cleanups.push(() => vi.unstubAllGlobals());
    setShortcutUser("u-off");
    cleanups.push(() => {
      setSingleKeyShortcuts(true);
      setShortcutUser(null);
    });
    setSingleKeyShortcuts(false);
    expect(singleKeyShortcutsOn()).toBe(false);
    expect(stored.get("filigree:single-key-shortcuts:u-off")).toBe("off");
    // Another user of the browser keeps their own choice.
    expect(singleKeyShortcutsOn("someone-else")).toBe(true);
    const s = new Selection();
    s.setOrder(["a", "b"]);
    cleanups.push(registerSelection(s));
    const move = vi.fn(() => true);
    cleanups.push(pushLayer({ moveDown: move }));
    expect(press(document.body, "c")).toBe(false);
    expect(press(document.body, "j")).toBe(false);
    expect(press(document.body, "?", { shiftKey: true })).toBe(false);
    expect(globals.createIssue).not.toHaveBeenCalled();
    expect(globals.openHelp).not.toHaveBeenCalled();
    expect(s.focusedId).toBeNull();
    expect(press(document.body, "k", { ctrlKey: true })).toBe(true);
    expect(globals.openPalette).toHaveBeenCalledTimes(1);
    expect(press(document.body, "ArrowDown", { altKey: true })).toBe(true);
    expect(move).toHaveBeenCalledTimes(1);
    s.focus("a");
    expect(press(document.body, "Escape")).toBe(true);
    expect(s.focusedId).toBeNull();
    // Hints for the keys that are off are not shown; Mod+K's still is.
    expect(keysOf("create")).toEqual([]);
    expect(keysOf("palette")).toEqual(["Ctrl", "K"]);
    setSingleKeyShortcuts(true);
    expect(stored.has("filigree:single-key-shortcuts:u-off")).toBe(false);
    expect(press(document.body, "c")).toBe(true);
  });

  it("S, P, A and L act on the issue of a focused Inbox row before the pane's", () => {
    cleanups.push(registerFocusedIssue("pane-issue"));
    const row = document.body.appendChild(document.createElement("a"));
    row.href = "#";
    row.dataset.shortcutIssue = "row-issue";
    row.focus();
    press(row, "s");
    expect(globals.pick).toHaveBeenLastCalledWith("status", "row-issue");
    row.blur();
    press(document.body, "s");
    expect(globals.pick).toHaveBeenLastCalledWith("status", "pane-issue");
  });

  it("? opens the shortcut list", () => {
    expect(press(document.body, "?", { shiftKey: true })).toBe(true);
    expect(globals.openHelp).toHaveBeenCalledTimes(1);
  });
});
