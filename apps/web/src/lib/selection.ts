// The list's and board's selection (UI layout spec §3): a focused issue that `J`/`K` move, and the
// issues `X` (or the row's checkbox) selects, `Shift`-click selecting a range. This is the API Task 2.7's
// keymap drives; the page sets the order its issues are shown in and registers its selection as the
// active one while it is mounted. Per issue reads (`isSelected`, `isFocused`) are tracked per key, so
// selecting one row re-renders that row and the bulk bar, not the list.
import { action, computed, makeObservable, observable, observableRef, type ObservableMap } from "mobx";

export class Selection {
  /** The page's issue ids in display order (rows and cards as shown, collapsed groups left out): J/K's path. */
  private order: readonly string[] = [];
  /** Every issue the page's filter holds, in display order, collapsed groups included: what a selection may keep. */
  private present: readonly string[] = [];
  private focused: string | null = null;
  /** Bumped by `moveFocus` (J/K): the list or board scrolls the focused issue into view and focuses its link. */
  private reveals = 0;
  private anchor: string | null = null;
  private readonly chosen: ObservableMap<string, true> = observable.map(undefined, { deep: false });
  /** Per id, whether it is focused: one entry, so a focus move re-renders two rows. */
  private readonly focusMarks: ObservableMap<string, true> = observable.map(undefined, { deep: false });

  constructor() {
    makeObservable<Selection, "focused" | "order" | "present" | "reveals">(this, {
      focused: observableRef,
      reveals: observable,
      order: observableRef,
      present: observableRef,
      size: computed,
      setOrder: action,
      focus: action,
      moveFocus: action,
      toggle: action,
      selectRange: action,
      clear: action,
    });
  }

  /** The focused issue (J/K), or null. */
  get focusedId(): string | null {
    return this.focused;
  }

  /** Changes each time J or K moves the focus: what the list and board react to by revealing it. */
  get revealRequest(): number {
    return this.reveals;
  }

  /** The selected ids, in display order (an issue in a collapsed group included). */
  get ids(): string[] {
    return this.present.filter((id) => this.chosen.has(id));
  }

  get size(): number {
    return this.chosen.size;
  }

  isSelected(id: string): boolean {
    return this.chosen.has(id);
  }

  isFocused(id: string): boolean {
    return this.focusMarks.has(id);
  }

  /**
   * The ids the page now shows, in order (`ids`), and every id its filter holds (`present`, by default the
   * same: a collapsed group's issues are present but not shown). Selected issues that are no longer present
   * (filtered out, or gone) are dropped, so a bulk change never reaches an issue the filter hides; collapsing
   * a group keeps its selected issues selected (the bar still counts them). The focus stays on shown issues.
   */
  setOrder(ids: readonly string[], present: readonly string[] = ids): void {
    this.order = ids;
    this.present = present;
    if (this.chosen.size > 0) {
      const kept = new Set(present);
      for (const id of [...this.chosen.keys()]) if (!kept.has(id)) this.chosen.delete(id);
    }
    if (this.focused !== null && !ids.includes(this.focused)) this.focus(null);
  }

  focus(id: string | null): void {
    if (this.focused !== null) this.focusMarks.delete(this.focused);
    this.focused = id;
    if (id !== null) this.focusMarks.set(id, true);
  }

  /** `J` (+1) and `K` (-1): the next or previous issue, from the first one when none is focused. */
  moveFocus(delta: 1 | -1): string | null {
    if (this.order.length === 0) return null;
    const at = this.focused === null ? -1 : this.order.indexOf(this.focused);
    const next = at < 0 ? (delta > 0 ? 0 : this.order.length - 1) : Math.max(0, Math.min(this.order.length - 1, at + delta));
    this.focus(this.order[next] ?? null);
    this.reveals++;
    return this.focused;
  }

  /** `X` on the focused issue, or a checkbox: selects or deselects `id` (the focused one by default). */
  toggle(id: string | null = this.focused): void {
    if (id === null) return;
    if (this.chosen.has(id)) this.chosen.delete(id);
    else this.chosen.set(id, true);
    this.anchor = id;
  }

  /** `Shift`-click: selects every issue from the last toggled one to `id`, inclusive. */
  selectRange(id: string): void {
    const from = this.anchor === null ? -1 : this.order.indexOf(this.anchor);
    const to = this.order.indexOf(id);
    if (to < 0) return;
    if (from < 0) {
      this.toggle(id);
      return;
    }
    const [lo, hi] = from < to ? [from, to] : [to, from];
    for (const each of this.order.slice(lo, hi + 1)) this.chosen.set(each, true);
    this.anchor = id;
  }

  clear(): void {
    this.chosen.clear();
    this.anchor = null;
  }
}

/** The selection of the list or board page on screen, for the keymap (Task 2.7); null on other pages. */
const active = observable.box<Selection | null>(null, { deep: false });

export function activeSelection(): Selection | null {
  return active.get();
}

/** Makes `selection` the active one; returns the function that unregisters it. */
export function registerSelection(selection: Selection): () => void {
  active.set(selection);
  return () => {
    if (active.get() === selection) active.set(null);
  };
}
