// The comment box (layout spec §5), for a new comment and for editing one. Ctrl/⌘ Enter sends; Escape
// cancels an edit. Typing `@` opens a picker of the members who can see the issue; choosing one inserts the
// mention. The field shows a mention as `@Name`, and the body sent carries the token `@[Name](userId)`
// (@filigree/domain), which Task 2.4 notifies from and the markdown renders as `@Name`: a mention typed by
// hand, or one whose name was edited after it was chosen, stays plain text.
import { mentionPattern, mentionToken, type Member } from "@filigree/domain";
import { observer } from "mobx-react-lite";
import { useId, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { assignableMembers } from "@/components/issues/pickers";
import { useFileInsert } from "@/components/issues/use-file-insert";
import { MemberAvatar } from "@/components/member-avatar";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

/** The most a comment holds (`commentBody` in @filigree/domain). */
const COMMENT_MAX = 100_000;
/** The most names the mention picker lists. */
const PICKER_MAX = 8;

/** The field's text and the mentions it holds, by the name shown. */
export interface Draft {
  text: string;
  mentions: ReadonlyMap<string, string>;
}

/** The name a mention shows: a token's name holds no `]` or line break. */
const shownName = (name: string) => name.replace(/\]/g, "").replace(/\s*\n\s*/g, " ");

/**
 * A stored body as the field shows it: each token as `@Name` (the member's current name when known), except
 * a token whose name the field already shows for another member, which stays as written.
 */
export function draftOf(body: string, members: ReadonlyMap<string, Member>): Draft {
  const mentions = new Map<string, string>();
  const text = body.replace(mentionPattern(), (raw, name: string, userId: string) => {
    const shown = shownName(members.get(userId)?.name ?? name);
    const taken = mentions.get(shown);
    if (taken !== undefined && taken !== userId) return raw;
    mentions.set(shown, userId);
    return `@${shown}`;
  });
  return { text, mentions };
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Code in markdown: a fenced block (to its end, or the text's) or an inline span. */
const CODE = /(```[\s\S]*?(?:```|$)|`[^`\n]*`)/;

/** The body to send: each `@Name` the picker inserted (as a whole word, outside code) becomes its token. */
export function bodyOf({ text, mentions }: Draft): string {
  if (mentions.size === 0) return text;
  // Longest first, so "@Ana Ruiz" wins over "@Ana".
  const names = [...mentions.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp);
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}_@])@(${names.join("|")})(?![\\p{L}\\p{N}_])`, "gu");
  // `split` with a capturing group puts the code parts at the odd indexes.
  return text
    .split(CODE)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(pattern, (whole, name: string) => {
            const userId = mentions.get(name);
            return userId === undefined ? whole : mentionToken(name, userId);
          }),
    )
    .join("");
}

/** The mention being typed before `caret`: the text after its `@` (one space allowed, for a surname), or null. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(?:^|[\s(])@([^\s@]*(?: [^\s@]*)?)$/u.exec(text.slice(0, caret));
  if (m === null) return null;
  return { start: caret - m[1]!.length - 1, query: m[1]! };
}

/** Members whose name, or a word of it, starts with `query`; case-insensitive. */
function matching(members: readonly Member[], query: string): Member[] {
  const q = query.toLocaleLowerCase();
  return members
    .filter((m) => {
      const name = m.name.toLocaleLowerCase();
      return name.startsWith(q) || name.split(/\s+/).some((word) => word.startsWith(q));
    })
    .slice(0, PICKER_MAX);
}

export const CommentComposer = observer(function CommentComposer({
  issue,
  initial = "",
  label,
  submitLabel,
  onSubmit,
  onCancel,
  autoFocus = false,
}: {
  issue: IssueView;
  /** The stored body to start from (an edit). */
  initial?: string;
  /** The field's accessible name. */
  label: string;
  submitLabel: string;
  /**
   * Sends the body; false keeps the draft (the change was refused). `restore` gives the sent text back to
   * the field, for a server that refuses the change later (a permanent reject).
   */
  onSubmit: (body: string, restore: () => void) => boolean;
  onCancel?: () => void;
  autoFocus?: boolean;
}) {
  const { store } = useWorkspace();
  const [draft, setDraft] = useState<Draft>(() => draftOf(initial, store.members));
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissedAt, setDismissedAt] = useState<number | null>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const hintId = useId();

  const typed = caret === null ? null : mentionQuery(draft.text, caret);
  const query = typed !== null && typed.start !== dismissedAt ? typed : null;
  const options = query === null ? [] : matching(assignableMembers(store, [issue]), query.query);
  const open = options.length > 0;
  const current = Math.min(active, options.length - 1);
  const empty = draft.text.trim() === "";

  const files = useFileInsert({
    issue,
    field,
    label: "Attach files to the comment",
    edit: (change) => setDraft((d) => ({ ...d, text: change(d.text) })),
  });
  const uploading = files.uploading;

  const readCaret = () => setCaret(field.current?.selectionStart ?? null);

  const choose = (member: Member) => {
    if (query === null) return;
    const name = shownName(member.name);
    const before = draft.text.slice(0, query.start);
    const after = draft.text.slice(query.start + 1 + query.query.length);
    // The field already shows this name for someone else: insert the token itself, so neither is lost.
    const taken = draft.mentions.get(name);
    const clash = taken !== undefined && taken !== member.userId;
    const inserted = `${clash ? mentionToken(name, member.userId) : `@${name}`} `;
    const mentions = clash ? draft.mentions : new Map(draft.mentions).set(name, member.userId);
    setDraft({ text: before + inserted + after.replace(/^ /, ""), mentions });
    const at = before.length + inserted.length;
    setCaret(at);
    setActive(0);
    requestAnimationFrame(() => {
      field.current?.focus();
      field.current?.setSelectionRange(at, at);
    });
  };

  const submit = () => {
    if (empty || uploading > 0) return;
    const body = bodyOf(draft);
    // The field counts what it shows; each mention's token adds the member's id.
    if (body.length > COMMENT_MAX) {
      toast.error(`That comment is too long to send: ${body.length.toLocaleString()} characters, of at most ${COMMENT_MAX.toLocaleString()}.`);
      return;
    }
    const sent = draft;
    // The field is empty unless the user started another comment: then the refused text goes first.
    const restore = () =>
      setDraft((now) =>
        now.text.trim() === "" ? sent : { text: `${sent.text}

${now.text}`, mentions: new Map([...sent.mentions, ...now.mentions]) },
      );
    if (onSubmit(body, restore)) {
      setDraft({ text: "", mentions: new Map() });
      setCaret(null);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setActive((current + step + options.length) % options.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        if (!(e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          choose(options[current]!);
          return;
        }
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setDismissedAt(query!.start);
        return;
      }
    }
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit();
    } else if (e.key === "Escape" && onCancel) {
      e.preventDefault();
      onCancel();
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <div className="relative">
        {open && (
          <ul
            id={listId}
            role="listbox"
            aria-label="Members"
            className="absolute bottom-full left-0 z-20 mb-1 w-64 max-w-full overflow-hidden rounded-md bg-popover p-1 text-popover-foreground shadow-overlay ring-1 ring-border"
          >
            {options.map((m, i) => (
              <li
                key={m.userId}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === current}
                // Keep the field's focus and caret: choose on mouse down, before the blur.
                onMouseDown={(e) => {
                  e.preventDefault();
                  choose(m);
                }}
                onMouseMove={() => setActive(i)}
                className={cn(
                  "flex h-8 cursor-default items-center gap-2 rounded-sm px-2 text-sm pointer-coarse:h-11",
                  i === current && "bg-accent text-accent-foreground",
                )}
              >
                <MemberAvatar name={m.name} image={m.image} className="size-5" />
                <span className="truncate">{m.name}</span>
              </li>
            ))}
          </ul>
        )}
        <div {...files.zoneProps}>
        <Textarea
          ref={field}
          aria-label={label}
          aria-describedby={hintId}
          // A combobox, so the picker's open state is announced; still a multi-line field.
          role="combobox"
          aria-multiline
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-autocomplete="list"
          aria-controls={open ? listId : undefined}
          aria-activedescendant={open ? `${listId}-${current}` : undefined}
          autoFocus={autoFocus}
          placeholder="Leave a comment…"
          value={draft.text}
          maxLength={COMMENT_MAX}
          onChange={(e) => {
            setDraft({ text: e.target.value, mentions: draft.mentions });
            setCaret(e.target.selectionStart);
            setActive(0);
          }}
          onSelect={readCaret}
          onClick={readCaret}
          onBlur={() => setCaret(null)}
          onKeyDown={onKeyDown}
          className={cn("min-h-20 leading-relaxed md:text-base", files.dragging && "border-water")}
        />
        </div>
      </div>
      <div className="flex items-center justify-end gap-3">
        {files.attachButton}
        <span id={hintId} className="min-w-0 text-xs text-ink-2">
          {files.enabled ? "Markdown. Type @ to mention someone, or paste a file." : "Markdown. Type @ to mention someone."}
        </span>
        {/* Always rendered, so a screen reader announces the text when it changes. */}
        <span role="status" className="mr-auto min-w-0 text-xs text-ink-2">
          {uploading > 0 ? `Uploading ${uploading === 1 ? "1 file" : `${uploading} files`}…` : ""}
        </span>
        <span className="hidden text-xs text-ink-2 sm:inline">
          <kbd className="font-sans">Ctrl</kbd> + <kbd className="font-sans">Enter</kbd>
        </span>
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button size="sm" disabled={empty || uploading > 0} onClick={submit}>
          {submitLabel}
        </Button>
      </div>
    </div>
  );
});
