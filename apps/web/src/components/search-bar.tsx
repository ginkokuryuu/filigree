// The query bar (Task 3.7; layout §2: the filter box becomes the query bar). One line of the query language
// (docs/query-language.md) in a CodeMirror editor, with the Lezer grammar of @filigree/query for highlighting and
// autocomplete. Its text is the list page's one filter model: the page compiles it over the local store on every
// keystroke, and the Filter menu and the legend strip write it too.
//
// One editor for the whole workspace, made once when the shell mounts (`QueryBarProvider`) and kept across list
// navigations: a page's `QueryBar` only moves the editor's element into its own slot and sets its text, so opening
// a list builds no editor (the click-to-page budget, Task 2.8). The editor reads the store through the provider for
// its suggestions, so it never holds a page's data.
//
// Highlighting uses the theme's own tokens: field names in the muted accent (water as text), values in ink, keywords
// and the minus in ink-2; the parser's error (the bar shows its message) gets the urgent ink's wavy underline.
// Suggestions: after `assignee:` (and `reporter:`) the members, written as their quoted full name (Task 3.2) and `me`;
// after `state:` the workflow states; after `label:` the labels; after `project:` the project keys; after `priority:`
// the priorities; after a date field a few relative dates; at a term's start, the field names.
import { acceptCompletion, autocompletion, closeCompletion, completionStatus, startCompletion, type Completion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { history, historyKeymap, standardKeymap } from "@codemirror/commands";
import { HighlightStyle, LRLanguage, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { Annotation, EditorState, Prec, RangeSetBuilder } from "@codemirror/state";
import { Decoration, EditorView, keymap, ViewPlugin, type DecorationSet, type ViewUpdate } from "@codemirror/view";
import { FIELDS, parseQuery, serializeValue, type Field } from "@filigree/query";
import { parser } from "@filigree/query/lezer";
import { styleTags, tags } from "@lezer/highlight";
import { Search } from "lucide-react";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { PRIORITY_WORDS } from "@/lib/display";
import { cn } from "@/lib/utils";
import type { WorkspaceStore } from "@/store/workspace-store";

export const queryLanguage = LRLanguage.define({
  name: "filigree-query",
  parser: parser.configure({
    props: [
      styleTags({
        FieldColon: tags.propertyName,
        "OrKw AndKw": tags.operatorKeyword,
        "Me Empty": tags.atom,
        Not: tags.operator,
        String: tags.string,
        "( )": tags.paren,
      }),
    ],
  }),
});

/** Classes, not colours: index.css gives each its token, light and dark. */
const highlight = HighlightStyle.define([
  { tag: tags.propertyName, class: "q-field" },
  { tag: [tags.operatorKeyword, tags.operator, tags.paren], class: "q-keyword" },
  { tag: tags.atom, class: "q-atom" },
]);

/** The error under the parser's offset: the word (or quoted phrase) there, or the last one before it at the end. */
function errorRange(doc: string, offset: number): [number, number] {
  let from = Math.min(offset, doc.length);
  if (from === doc.length) {
    // An error at the end ("expected a value after state:"): underline what came last.
    while (from > 0 && /\s/.test(doc[from - 1]!)) from--;
    let start = from;
    while (start > 0 && !/[\s(),]/.test(doc[start - 1]!)) start--;
    return start < from ? [start, from] : [Math.max(0, from - 1), from];
  }
  let to = from;
  if (doc[from] === '"') to = doc.length;
  else while (to < doc.length && !/[\s(),"]/.test(doc[to]!)) to++;
  return [from, Math.max(to, from + 1)];
}

const errorMark = Decoration.mark({ class: "q-error" });

/** The parser's error as a mark: the same `parseQuery` the page filters with, so the two never disagree. */
const errorUnderline = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(u: ViewUpdate) {
      if (u.docChanged) this.decorations = this.build(u.view);
    }
    build(view: EditorView): DecorationSet {
      const doc = view.state.doc.toString();
      const parsed = parseQuery(doc);
      const builder = new RangeSetBuilder<Decoration>();
      if (!parsed.ok && doc.length > 0) {
        const [from, to] = errorRange(doc, parsed.error.offset);
        if (to <= doc.length && from < to) builder.add(from, to, errorMark);
      }
      return builder.finish();
    }
  },
  { decorations: (p) => p.decorations },
);

/** A change the page made (its text from the URL, a menu): not reported back to it as typing. */
const external = Annotation.define<boolean>();

/** What the page whose bar holds the editor wants told. `caret`: where the cursor is after the edit (`liveQuery`). */
export interface QueryBarHandlers {
  onChange: (query: string, caret: number) => void;
}

const FIELD_INFO: Record<Field, string> = {
  project: "project key",
  assignee: "member",
  state: "status",
  label: "label",
  priority: "priority",
  created: "date",
  updated: "date",
  reporter: "member",
};

const DATE_SUGGESTIONS: readonly [string, string][] = [
  [">now-7d", "the last 7 days"],
  [">now-30d", "the last 30 days"],
  ["<now-30d", "more than 30 days ago"],
  ["now", "today (UTC)"],
];

/** `value` as written after a field's colon: quoted when it must be (`"Ana Lima"`), bare otherwise. */
const written = (value: string): string => serializeValue({ kind: "text", value });

/** The suggestions for a field's value, from the store. */
function valueOptions(store: WorkspaceStore, field: Field): Completion[] {
  const opts: Completion[] = [];
  // `boost` keeps this order (`me` first, states by workflow position) where nothing typed yet ranks them.
  const add = (label: string, displayLabel: string, detail?: string) =>
    opts.push({ label, displayLabel, boost: -opts.length, ...(detail === undefined ? {} : { detail }) });
  switch (field) {
    case "assignee":
    case "reporter": {
      add("me", "me", "you");
      if (field === "assignee") add("empty", "empty", "no assignee");
      const names = [...store.members.values()].map((m) => m.name).sort((a, b) => a.localeCompare(b));
      for (const name of names) add(written(name), name);
      break;
    }
    case "state": {
      const seen = new Set<string>();
      const states = [...store.workflowStates.values()].sort((a, b) => a.position - b.position);
      for (const s of states) {
        const key = s.name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        add(written(s.name), s.name);
      }
      break;
    }
    case "label": {
      add("empty", "empty", "no label");
      const labels = [...store.labels.values()].filter((l) => l.archivedAt === null).sort((a, b) => a.name.localeCompare(b.name));
      for (const l of labels) add(written(l.name), l.name);
      break;
    }
    case "project":
      for (const p of [...store.projects.values()].filter((x) => x.archivedAt === null).sort((a, b) => a.key.localeCompare(b.key))) add(p.key, p.key, p.name);
      break;
    case "priority":
      for (const p of [1, 2, 3, 4, 0] as const) add(PRIORITY_WORDS[p], PRIORITY_WORDS[p]);
      break;
    case "created":
    case "updated":
      for (const [value, detail] of DATE_SUGGESTIONS) add(value, value, detail);
      break;
  }
  return opts;
}

/** Inserts a field name with its colon, then asks for that field's values. */
function fieldOption(field: Field): Completion {
  return {
    label: `${field}:`,
    detail: FIELD_INFO[field],
    apply: (view, _completion, from, to) => {
      view.dispatch({ changes: { from, to, insert: `${field}:` }, selection: { anchor: from + field.length + 1 } });
      startCompletion(view);
    },
  };
}

/**
 * The suggestions at the cursor. Inside a field's value list (a `Field` node, whose `FieldColon` names the field),
 * that field's values; at the start of a term, the field names.
 */
export function completions(store: () => WorkspaceStore | null) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const source = store();
    if (source === null) return null;
    const tree = syntaxTree(ctx.state);
    let field: Field | null = null;
    let valuesFrom = 0;
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(ctx.pos, -1); node !== null; node = node.parent) {
      if (node.name === "Field") {
        const colon = node.getChild("FieldColon");
        if (colon !== null) {
          field = ctx.state.sliceDoc(colon.from, colon.to - 1).toLowerCase() as Field;
          valuesFrom = colon.to;
        }
        break;
      }
    }
    if (field !== null && FIELDS.includes(field)) {
      // The value being typed: a quoted phrase so far, or a word.
      const word = ctx.matchBefore(/(?:"(?:[^"\\]|\\.)*|[^\s(),"-][^\s(),"]*)$/);
      // Never before the colon: `assignee:an` replaces `an`.
      const from = Math.max(word?.from ?? ctx.pos, valuesFrom);
      return { from, options: valueOptions(source, field), validFor: /^(?:"(?:[^"\\]|\\.)*"?|[^\s(),"]*)$/ };
    }
    // Two letters at least, so a one-letter word does not pop the list up (Ctrl+Space asks for it at once).
    const word = ctx.matchBefore(/[A-Za-z]+$/);
    if ((word === null || word.to - word.from < 2) && !ctx.explicit) return null;
    // Only at a term's start: not inside `foo-bar` or after a quote; a `-` counts only as a negation (`-lab`).
    const from = word?.from ?? ctx.pos;
    const lead = ctx.state.sliceDoc(Math.max(0, from - 2), from);
    if (!/(?:^|[\s(,])-?$/.test(lead)) return null;
    return { from, options: FIELDS.map(fieldOption), validFor: /^[A-Za-z]*$/ };
  };
}

/** The one editor and the page that holds it now. */
/**
 * The one editor and the page that holds it now. The view is made on first use and again after `destroy`: React's
 * StrictMode (dev) runs the provider's cleanup and setup once more on mount, which must not leave a destroyed view
 * that ignores every keystroke (fix round 1, I3); the page's bar sets the new view's text when it attaches.
 */
class QueryBarController {
  private current: EditorView | null = null;
  private handlers: QueryBarHandlers | null = null;
  store: WorkspaceStore | null = null;

  /** The live editor (made now if there is none). */
  get view(): EditorView {
    this.current ??= this.create();
    return this.current;
  }

  private create(): EditorView {
    return new EditorView({
      state: EditorState.create({
        doc: "",
        extensions: [
          history(),
          // One line: a pasted line break becomes a space.
          EditorState.transactionFilter.of((tr) =>
            tr.newDoc.lines > 1 ? [tr, { changes: { from: 0, to: tr.newDoc.length, insert: tr.newDoc.sliceString(0, undefined, " ") }, sequential: true }] : tr,
          ),
          Prec.highest(
            keymap.of([
              // Escape closes the suggestions when they show; otherwise it clears a query (as the filter box did), or
              // leaves an empty bar. Enter adds no line.
              {
                key: "Escape",
                run: (view) => {
                  if (completionStatus(view.state) === "active") return false;
                  closeCompletion(view);
                  if (view.state.doc.length > 0) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "" } });
                  else view.contentDOM.blur();
                  return true;
                },
              },
              // Enter takes the selected suggestion; it never adds a line (which the one-line filter would make a space).
              {
                key: "Enter",
                run: (view) => {
                  if (completionStatus(view.state) === "active") acceptCompletion(view);
                  return true;
                },
              },
            ]),
          ),
          keymap.of([...standardKeymap, ...historyKeymap]),
          queryLanguage,
          syntaxHighlighting(highlight),
          errorUnderline,
          autocompletion({ override: [completions(() => this.store)], icons: false, activateOnTyping: true, interactionDelay: 0, tooltipClass: () => "q-suggestions" }),
          EditorView.editorAttributes.of({ class: "query-bar" }),
          EditorView.contentAttributes.of({ role: "searchbox", "aria-label": "Filter issues", "aria-placeholder": "Filter issues…", "aria-multiline": "false", spellcheck: "false", autocapitalize: "off", autocorrect: "off" }),
          EditorView.updateListener.of((u) => {
            if (!u.docChanged || u.transactions.some((tr) => tr.annotation(external) === true)) return;
            this.handlers?.onChange(u.state.doc.toString(), u.state.selection.main.head);
          }),
        ],
      }),
    });
  }

  /** The bar of `handlers`' page takes the editor: into `slot`, with `value` as its text. */
  attach(slot: HTMLElement, handlers: QueryBarHandlers, value: string): void {
    this.handlers = handlers;
    const dom = this.view.dom;
    if (dom.parentElement !== slot) slot.replaceChildren(dom);
    this.setValue(value);
  }

  detach(handlers: QueryBarHandlers): void {
    if (this.handlers === handlers) this.handlers = null;
  }

  /** Sets the text from the page (the URL, a menu); a no-op when it already holds it, so typing never fights it. */
  setValue(value: string): void {
    const doc = this.view.state.doc.toString();
    if (doc === value) return;
    this.view.dispatch({ changes: { from: 0, to: doc.length, insert: value }, annotations: external.of(true), selection: { anchor: value.length } });
  }

  focus(): void {
    this.view.focus();
    this.view.dispatch({ selection: { anchor: 0, head: this.view.state.doc.length } });
  }

  destroy(): void {
    const view = this.current;
    this.current = null;
    view?.dom.remove();
    view?.destroy();
  }
}

const QueryBarContext = createContext<QueryBarController | null>(null);

/** Makes the workspace's one query editor (once, when the shell mounts) and keeps it until the shell goes. */
export function QueryBarProvider({ store, children }: { store: WorkspaceStore; children: ReactNode }) {
  const [controller] = useState(() => new QueryBarController());
  controller.store = store;
  useLayoutEffect(() => () => controller.destroy(), [controller]);
  return <QueryBarContext.Provider value={controller}>{children}</QueryBarContext.Provider>;
}

/** The editor, for the `/` shortcut. */
export function useQueryBar(): QueryBarController {
  const controller = useContext(QueryBarContext);
  if (controller === null) throw new Error("QueryBar outside QueryBarProvider");
  return controller;
}

/**
 * The page's query bar: the shared editor, moved into this slot. `value` is the page's query (it wins when it
 * changes from outside: the URL, the Filter menu, a saved search); `onChange` gets every keystroke's text.
 */
export function QueryBar({
  value,
  onChange,
  invalid,
  describedBy,
  className,
  autoFocus,
}: {
  value: string;
  onChange: (query: string, caret: number) => void;
  /** The query does not parse: the box takes the error ring (the message is the page's, under the bar). */
  invalid: boolean;
  /** The id of that message. */
  describedBy?: string;
  className?: string;
  autoFocus?: boolean;
}) {
  const controller = useQueryBar();
  const slot = useRef<HTMLDivElement>(null);
  const handlers = useRef<QueryBarHandlers>({ onChange });
  handlers.current.onChange = onChange;
  useLayoutEffect(() => {
    const own = handlers.current;
    controller.attach(slot.current!, own, value);
    if (autoFocus === true) controller.view.focus();
    return () => controller.detach(own);
    // Attached once per mount (`value` and `autoFocus` as they are then); the next effect keeps `value` in step.
  }, [controller]);
  useLayoutEffect(() => controller.setValue(value), [controller, value]);
  useLayoutEffect(() => {
    const content = controller.view.contentDOM;
    if (invalid) content.setAttribute("aria-invalid", "true");
    else content.removeAttribute("aria-invalid");
    if (describedBy !== undefined && invalid) content.setAttribute("aria-describedby", describedBy);
    else content.removeAttribute("aria-describedby");
  }, [controller, invalid, describedBy]);
  return (
    <div className={cn("relative flex min-w-0 items-center", className)} data-invalid={invalid || undefined}>
      <Search aria-hidden className="pointer-events-none absolute left-2 z-10 size-3.5 text-ink-2" />
      {/* Outside the editable text, so it is never part of the box's text (what a copy or a test reads). */}
      {value === "" && (
        <span aria-hidden className="pointer-events-none absolute left-7 z-10 text-base text-muted-foreground md:text-sm">
          Filter issues…
        </span>
      )}
      <div ref={slot} className="min-w-0 flex-1" />
    </div>
  );
}
