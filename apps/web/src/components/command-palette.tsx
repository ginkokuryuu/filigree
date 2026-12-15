// The command palette (UI layout spec §6, Task 2.7), opened with Mod+K or the sidebar's Search row: one input,
// then the groups, in layout §6's order: Issues (key or title, from the local store; none deleted or archived),
// Navigation (inbox, my issues, all issues, settings, trash, each project) and Actions (for the focused issue,
// change its status, priority, assignee or labels; then new issue and the shortcut list). The first row is
// selected, so Enter after typing an issue's key or title opens it. The field actions open a page of the palette
// with that field's values; S, P, A and L open the same pages when the focused issue shows no picker for the
// field (a hidden column, a narrow row).
//
// 640px wide, on the popover ground with the hairline ring and the overlay shadow, over the flat scrim. It
// opens with no entrance and within one frame: it is bundled (no lazy chunk), it reads the local store, and
// the Issues group scans the store only once there is a query, keeping at most eight matches.
import type { Label, Member, WorkflowState } from "@filigree/domain";
import { useNavigate } from "@tanstack/react-router";
import { Command } from "cmdk";
import {
  ArrowLeft,
  Check,
  CircleDot,
  CircleUserRound,
  Inbox,
  Keyboard,
  LayoutList,
  Search,
  Settings,
  SignalHigh,
  SquarePen,
  Tag,
  Trash2,
  UserRound,
  type LucideIcon,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import { Dialog as DialogPrimitive } from "radix-ui";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { activeProjects, statesOf, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { issueKeyLabel, issueParam } from "@/components/issues/issue-row";
import { activeLabels, applyToIssues, assignableMembers, canEditIssues, patchIssues } from "@/components/issues/pickers";
import { PriorityIcon } from "@/components/issues/priority-icon";
import { StatusIcon } from "@/components/issues/status-icon";
import { MemberAvatar } from "@/components/member-avatar";
import { Dialog, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { PRIORITY_LABELS, PRIORITY_ORDER } from "@/lib/display";
import { searchableIssues } from "@/lib/list-view";
import { projectSwatch, swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { afterNextFrame, markNavStart, settleNavStart } from "@/perf/nav-timing";
import type { IssueView } from "@/store/workspace-store";
import { ShortcutHelp } from "./shortcut-help";
import { keysOf, matchBinding, type PickerField, type ShortcutAction } from "./shortcuts";

// --- search ---

/** At most this many issues in the Issues group. */
const ISSUE_LIMIT = 8;

/** True when every word of `query` appears in `text`, ignoring case. */
export function matchesText(text: string, query: string): boolean {
  const haystack = text.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

type Searchable = Pick<IssueView, "id" | "key" | "title" | "updatedAt">;

/**
 * The issues a query finds: the exact key first, then keys whose number is the query, keys it starts, titles
 * it starts, and titles and keys holding every word; within a rank, the most recently updated first.
 */
export function searchIssues<T extends Searchable>(issues: Iterable<T>, query: string, limit = ISSUE_LIMIT): T[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [];
  const words = q.split(/\s+/);
  // The best `limit` in one pass, kept in order (no sort of every match): a one-letter query matches nearly all.
  const best: { issue: T; rank: number }[] = [];
  const before = (a: { issue: T; rank: number }, b: { issue: T; rank: number }) => a.rank - b.rank || b.issue.updatedAt - a.issue.updatedAt;
  for (const issue of issues) {
    const key = (issue.key ?? "").toLowerCase();
    const number = key.slice(key.indexOf("-") + 1);
    let rank: number;
    if (key !== "" && key === q) rank = 0;
    else if (key !== "" && number === q) rank = 1;
    else if (key !== "" && (key.startsWith(q) || number.startsWith(q))) rank = 2;
    else {
      // Only an issue the key did not place pays for its title in lower case.
      const title = issue.title.toLowerCase();
      if (title.startsWith(q)) rank = 3;
      else if (words.every((w) => title.includes(w) || key.includes(w))) rank = 4;
      else continue;
    }
    const entry = { issue, rank };
    if (best.length === limit && before(entry, best[limit - 1]!) >= 0) continue;
    let at = best.length;
    while (at > 0 && before(entry, best[at - 1]!) < 0) at--;
    best.splice(at, 0, entry);
    if (best.length > limit) best.pop();
  }
  return best.map((r) => r.issue);
}

// --- the provider ---

/** The palette's root, or one field's page for an issue. */
export type PalettePage = "root" | PickerField;

interface PaletteOptions {
  page?: PalettePage;
  /** The issue its field actions change: the focused one (`focusedIssue()`), or none. */
  issueId?: string | null;
}

interface CommandPalette {
  open(options?: PaletteOptions): void;
  openHelp(): void;
}

const PaletteContext = createContext<CommandPalette | null>(null);

export function useCommandPalette(): CommandPalette {
  const value = useContext(PaletteContext);
  if (value === null) throw new Error("useCommandPalette outside CommandPaletteProvider");
  return value;
}

/** The palette and the shortcut list, for the shell; `useCommandPalette` opens them. */
export function CommandPaletteProvider({ children }: { children: ReactNode }) {
  // A new key per opening starts the palette afresh (empty query, its page).
  const [session, setSession] = useState<{ key: number; page: PalettePage; issueId: string | null } | null>(null);
  const [help, setHelp] = useState(false);
  const open = useCallback(
    (options: PaletteOptions = {}) =>
      setSession((s) => ({ key: (s?.key ?? 0) + 1, page: options.page ?? "root", issueId: options.issueId ?? null })),
    [],
  );
  const openHelp = useCallback(() => setHelp(true), []);
  const value = useMemo(() => ({ open, openHelp }), [open, openHelp]);
  return (
    <PaletteContext.Provider value={value}>
      {children}
      <Dialog open={session !== null} onOpenChange={(o) => !o && setSession(null)}>
        {session !== null && (
          <PaletteContent
            key={session.key}
            initialPage={session.page}
            issueId={session.issueId}
            // Closes this session only: a close scheduled by one opening never closes the next one.
            onClose={() => setSession((open) => (open?.key === session.key ? null : open))}
            onHelp={() => {
              setSession(null);
              setHelp(true);
            }}
          />
        )}
      </Dialog>
      <ShortcutHelp open={help} onOpenChange={setHelp} />
    </PaletteContext.Provider>
  );
}

// --- the palette ---

const PLACEHOLDER: Record<PalettePage, string> = {
  root: "Search issues, or type a command…",
  status: "Change status…",
  priority: "Change priority…",
  assignee: "Assign to…",
  labels: "Change labels…",
};

/** Group headings are caps labels, as menu labels are. */
const GROUP =
  "[&_[cmdk-group-heading]]:caps [&_[cmdk-group-heading]]:flex [&_[cmdk-group-heading]]:h-7 [&_[cmdk-group-heading]]:items-end [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&+&]:mt-1";

/** A 40px row (44px on coarse pointers); the active one takes the accent tint, as the pickers' rows do. */
const ITEM =
  "group/item flex h-row cursor-default items-center gap-3 rounded-sm px-3 text-sm text-ink select-none data-[selected=true]:bg-accent data-[disabled=true]:text-ink-2 pointer-coarse:h-touch [&_svg]:shrink-0";

/** A click on a row leaves the focus in the field (a label toggled from its page, then more typing). */
const keepFocus = (e: { preventDefault(): void }) => e.preventDefault();

/** A shortcut hint at a row's end: ink-2, turning ink on the active row (ink-2 on a tint can fall under 4.5:1). */
function Hint({ action }: { action: ShortcutAction }) {
  const keys = keysOf(action);
  // A single key turned off (Settings → Profile) shows no hint.
  if (keys.length === 0) return null;
  return (
    <kbd aria-hidden className="ml-auto flex gap-1 font-sans text-xs text-ink-2 tabular-nums group-data-[selected=true]/item:text-ink">
      {keys.map((k) => (
        <span key={k}>{k}</span>
      ))}
    </kbd>
  );
}

function Row({
  value,
  onSelect,
  icon: Icon,
  children,
  hint,
  checked,
  checkedLabel = "current",
}: {
  value: string;
  onSelect: () => void;
  icon?: LucideIcon;
  children: ReactNode;
  hint?: ShortcutAction;
  checked?: boolean;
  /** What the check means to assistive tech: the field's current value, or (labels) applied. */
  checkedLabel?: string;
}) {
  return (
    <Command.Item value={value} onSelect={onSelect} onMouseDown={keepFocus} className={ITEM}>
      {Icon !== undefined && <Icon aria-hidden className="size-4 text-ink-2" />}
      {children}
      {hint !== undefined && <Hint action={hint} />}
      {checked !== undefined && (
        <span className="ml-auto flex size-4 items-center justify-center">
          {checked && (
            <>
              <Check aria-hidden className="size-4" />
              <span className="sr-only">, {checkedLabel}</span>
            </>
          )}
        </span>
      )}
    </Command.Item>
  );
}

const PaletteContent = observer(function PaletteContent({
  initialPage,
  issueId,
  onClose,
  onHelp,
}: {
  initialPage: PalettePage;
  issueId: string | null;
  onClose: () => void;
  onHelp: () => void;
}) {
  const { workspace, store, user } = useWorkspace();
  const navigate = useNavigate();
  const createIssue = useCreateIssue();
  const issue = issueId === null ? undefined : store.issues.get(issueId);
  // A deleted issue takes no change (it is read-only until restored), so it has no field actions.
  const canEdit = canEditIssues(store, user.id) && issue?.deletedAt == null;
  // A field page needs an issue the user may change; otherwise the palette opens at its root.
  const [page, setPage] = useState<PalettePage>(issue !== undefined && canEdit ? initialPage : "root");
  const [query, setQuery] = useState("");
  const project = issue === undefined ? undefined : store.projects.get(issue.projectId);
  const key = issue === undefined ? undefined : issueKeyLabel(issue, project?.key);

  const go = (to: () => void) => {
    onClose();
    to();
  };
  /**
   * A row that opens a page: its Enter or click starts the click-to-page measure (perf/nav-timing.ts). Once the
   * new page has rendered, the palette leaves the screen in that same frame (its scrim and panel are hidden, a
   * style change and no render), and unmounts in the task after the frame: the dialog's teardown (focus restore,
   * `aria-hidden` and scroll-lock cleanup, the results' unmount) is not part of the page change. Closed before
   * the navigation, that teardown restyled the old page for nothing (Task 2.8). A "go to" the page already shown
   * commits nothing: its start mark is dropped once the navigation settles.
   */
  const goTo = (to: () => Promise<void>) => {
    const start = markNavStart();
    void to().finally(() => {
      settleNavStart(start);
      for (const el of [overlay.current, content.current]) el?.style.setProperty("display", "none");
      // Hidden, it no longer takes keys: the keymap treats it as closed, and its field gives up the focus, so a
      // Mod+K pressed before it unmounts opens a new palette instead of closing this one (keyboard.spec flake).
      content.current?.setAttribute("data-leaving", "");
      if (content.current?.contains(document.activeElement)) (document.activeElement as HTMLElement).blur();
      afterNextFrame(onClose);
    });
  };
  const overlay = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const openPage = (next: PalettePage) => {
    setPage(next);
    setQuery("");
    // A click on a row (or the back button) takes the focus; typing goes on in the field.
    input.current?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    // Backspace in an empty field goes back to the root; Mod+K closes the palette again.
    if (e.key === "Backspace" && query === "" && page !== "root") {
      e.preventDefault();
      openPage("root");
    } else if (matchBinding(e)?.action === "palette") {
      e.preventDefault();
      onClose();
    }
  };

  let body: ReactNode;
  if (page !== "root" && issue !== undefined) {
    body = <FieldPage field={page} issue={issue} query={query} onDone={onClose} />;
  } else {
    // Never an issue in the Trash, an archived one, or one of an archived project (Task 3.8).
    const issues = searchIssues(searchableIssues(store), query);
    const nav: { value: string; label: string; icon: LucideIcon; run: () => Promise<void> }[] = [
      { value: "nav:inbox", label: "Inbox", icon: Inbox, run: () => navigate({ to: "/w/$slug/inbox", params: { slug: workspace.slug }, search: {} }) },
      { value: "nav:my-issues", label: "My issues", icon: CircleUserRound, run: () => navigate({ to: "/w/$slug/my-issues", params: { slug: workspace.slug }, search: {} }) },
      { value: "nav:issues", label: "All issues", icon: LayoutList, run: () => navigate({ to: "/w/$slug/issues", params: { slug: workspace.slug }, search: {} }) },
      { value: "nav:settings", label: "Settings", icon: Settings, run: () => navigate({ to: "/w/$slug/settings", params: { slug: workspace.slug } }) },
      { value: "nav:trash", label: "Trash", icon: Trash2, run: () => navigate({ to: "/w/$slug/trash", params: { slug: workspace.slug } }) },
    ];
    const navShown = nav.filter((n) => matchesText(`go to ${n.label}`, query));
    const projects = activeProjects(store).filter((p) => matchesText(`go to ${p.key} ${p.name} project`, query));
    const fields: { field: PickerField; label: string; icon: LucideIcon; hint: ShortcutAction }[] = [
      { field: "status", label: "Change status…", icon: CircleDot, hint: "status" },
      { field: "priority", label: "Change priority…", icon: SignalHigh, hint: "priority" },
      { field: "assignee", label: "Assign to…", icon: UserRound, hint: "assign" },
      { field: "labels", label: "Change labels…", icon: Tag, hint: "labels" },
    ];
    const fieldsShown = issue !== undefined && canEdit ? fields.filter((f) => matchesText(`${f.label} ${key ?? ""}`, query)) : [];
    const actions = [
      ...(matchesText("New issue create", query) ? [{ value: "act:new", label: "New issue", icon: SquarePen, hint: "create" as const, run: () => go(() => createIssue.open(project?.id)) }] : []),
      ...(matchesText("Keyboard shortcuts help", query) ? [{ value: "act:help", label: "Keyboard shortcuts", icon: Keyboard, hint: "help" as const, run: onHelp }] : []),
    ];
    body = (
      <>
        {issues.length > 0 && (
          <Command.Group heading="Issues" className={GROUP}>
            {issues.map((i) => (
              <IssueResult
                key={i.id}
                issue={i}
                onSelect={() => goTo(() => navigate({ to: "/w/$slug/issue/$key", params: { slug: workspace.slug, key: issueParam(i) } }))}
              />
            ))}
          </Command.Group>
        )}
        {navShown.length + projects.length > 0 && (
          <Command.Group heading="Navigation" className={GROUP}>
            {navShown.map((n) => (
              <Row key={n.value} value={n.value} icon={n.icon} onSelect={() => goTo(n.run)}>
                {n.label}
              </Row>
            ))}
            {projects.map((p) => (
              <Row
                key={p.id}
                value={`project:${p.id}`}
                onSelect={() => goTo(() => navigate({ to: "/w/$slug/issues", params: { slug: workspace.slug }, search: { project: p.key } }))}
              >
                <span aria-hidden className="mx-[3px] size-2.5 shrink-0 rounded-[1px]" style={{ background: swatchColor(projectSwatch(p)) }} />
                <span className="w-key-sm shrink-0 key-ref text-xs text-ink-2 group-data-[selected=true]/item:text-ink">{p.key}</span>
                <span className="min-w-0 truncate">{p.name}</span>
              </Row>
            ))}
          </Command.Group>
        )}
        {fieldsShown.length + actions.length > 0 && (
          <Command.Group heading="Actions" className={GROUP}>
            {/* The focused issue's changes first, each naming the issue by its key. */}
            {fieldsShown.map((f) => (
              <Row key={f.field} value={`field:${f.field}`} icon={f.icon} hint={f.hint} onSelect={() => openPage(f.field)}>
                <span className="min-w-0 truncate">{f.label}</span>
                <span className={cn("shrink-0 key-ref text-xs text-ink-2 group-data-[selected=true]/item:text-ink", issue?.key === null && "unconfirmed")}>{key}</span>
              </Row>
            ))}
            {actions.map((a) => (
              <Row key={a.value} value={a.value} icon={a.icon} hint={a.hint} onSelect={a.run}>
                {a.label}
              </Row>
            ))}
          </Command.Group>
        )}
      </>
    );
  }

  return (
    <DialogPortal>
      {/* No entrance: the scrim and the panel are there in the frame the key was pressed (DESIGN.md). */}
      <DialogPrimitive.Overlay ref={overlay} className="fixed inset-0 z-50 bg-scrim" />
      <DialogPrimitive.Content
        ref={content}
        aria-describedby={undefined}
        className="fixed top-4 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-palette max-w-[calc(100%-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-md bg-popover text-popover-foreground shadow-overlay ring-1 ring-border outline-none sm:top-[12dvh] sm:max-h-[76dvh]"
      >
        <DialogTitle className="sr-only">Command palette</DialogTitle>
        <Command shouldFilter={false} loop label="Command palette" onKeyDown={onKeyDown} className="flex min-h-0 flex-col">
          <div className="flex h-12 shrink-0 items-center gap-2.5 border-b px-4 pointer-coarse:h-14">
            {page === "root" ? (
              <Search aria-hidden className="size-4 shrink-0 text-ink-2" />
            ) : (
              <button
                type="button"
                aria-label="Back to all commands"
                onClick={() => openPage("root")}
                className="-ml-1.5 grid size-7 shrink-0 place-items-center rounded-md text-ink-2 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring pointer-coarse:size-11"
              >
                <ArrowLeft aria-hidden className="size-4" />
              </button>
            )}
            {page !== "root" && key !== undefined && (
              <span className="shrink-0 rounded-md border px-1.5 py-px text-[11px] leading-4 font-bold tracking-[0.08em] text-ink-2">{key}</span>
            )}
            <Command.Input
              ref={input}
              autoFocus
              value={query}
              onValueChange={setQuery}
              placeholder={PLACEHOLDER[page]}
              className="h-full min-w-0 flex-1 bg-transparent text-base text-ink outline-none placeholder:text-ink-2"
            />
          </div>
          <Command.List className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1 [scroll-padding-block:4px]">
            <Command.Empty className="flex h-row items-center px-3 text-sm text-ink-2">
              {query.trim() === "" ? "Nothing to show." : `Nothing matches “${query.trim()}”.`}
            </Command.Empty>
            {body}
          </Command.List>
          <div aria-hidden className="hidden h-8 shrink-0 items-center gap-4 border-t px-4 text-xs text-ink-2 sm:flex pointer-coarse:hidden">
            <span>
              <kbd className="font-sans font-semibold text-ink">↑</kbd> <kbd className="font-sans font-semibold text-ink">↓</kbd> move
            </span>
            <span>
              <kbd className="font-sans font-semibold text-ink">Enter</kbd> {page === "labels" ? "add or remove" : "open"}
            </span>
            {page !== "root" && (
              <span>
                <kbd className="font-sans font-semibold text-ink">Backspace</kbd> back
              </span>
            )}
            <span className="ml-auto">
              <kbd className="font-sans font-semibold text-ink">Esc</kbd> close
            </span>
          </div>
        </Command>
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});

/** An issue in the Issues group: status symbol, key in its 64px column, title. */
const IssueResult = observer(function IssueResult({ issue, onSelect }: { issue: IssueView; onSelect: () => void }) {
  const { store } = useWorkspace();
  const state = store.workflowStates.get(issue.stateId);
  const key = issueKeyLabel(issue, store.projects.get(issue.projectId)?.key);
  return (
    <Command.Item value={`issue:${issue.id}`} onSelect={onSelect} onMouseDown={keepFocus} className={ITEM}>
      <StatusIcon category={state?.category} {...store.stateLook(issue.stateId)} />
      <span className={cn("w-key shrink-0 truncate key-ref text-xs text-ink-2 group-data-[selected=true]/item:text-ink", issue.key === null && "unconfirmed")}>
        {key}
      </span>
      <span className="min-w-0 truncate">{issue.title}</span>
    </Command.Item>
  );
});

/** One field's values for the issue; choosing one changes it (optimistic) and closes, except labels, which toggle. */
const FieldPage = observer(function FieldPage({
  field,
  issue,
  query,
  onDone,
}: {
  field: PickerField;
  issue: IssueView;
  query: string;
  onDone: () => void;
}) {
  const { store, client } = useWorkspace();
  if (field === "status") {
    const states: WorkflowState[] = statesOf(store, issue.projectId).filter((s) => matchesText(s.name, query));
    return (
      <Command.Group heading="Status" className={GROUP}>
        {states.map((s) => (
          <Row
            key={s.id}
            value={`status:${s.id}`}
            checked={s.id === issue.stateId}
            onSelect={() => {
              patchIssues(client, [issue], { stateId: s.id });
              onDone();
            }}
          >
            <StatusIcon category={s.category} {...store.stateLook(s.id)} />
            <span className="min-w-0 truncate">{s.name}</span>
          </Row>
        ))}
      </Command.Group>
    );
  }
  if (field === "priority") {
    const priorities = PRIORITY_ORDER.filter((p) => matchesText(PRIORITY_LABELS[p], query));
    return (
      <Command.Group heading="Priority" className={GROUP}>
        {priorities.map((p) => (
          <Row
            key={p}
            value={`priority:${p}`}
            checked={p === issue.priority}
            onSelect={() => {
              patchIssues(client, [issue], { priority: p });
              onDone();
            }}
          >
            <PriorityIcon priority={p} />
            {PRIORITY_LABELS[p]}
          </Row>
        ))}
      </Command.Group>
    );
  }
  if (field === "assignee") {
    const members: (Member | null)[] = [null, ...assignableMembers(store, [issue])].filter((m) => matchesText(m?.name ?? "Unassigned no one", query));
    return (
      <Command.Group heading="Assignee" className={GROUP}>
        {members.map((m) => (
          <Row
            key={m?.userId ?? "none"}
            value={`assignee:${m?.userId ?? "none"}`}
            checked={(m?.userId ?? null) === issue.assigneeId}
            onSelect={() => {
              patchIssues(client, [issue], { assigneeId: m?.userId ?? null });
              onDone();
            }}
          >
            <MemberAvatar name={m?.name ?? null} image={m?.image ?? null} className="size-5" />
            <span className="min-w-0 truncate">{m?.name ?? "Unassigned"}</span>
          </Row>
        ))}
      </Command.Group>
    );
  }
  const on = store.labelIds.get(issue.id);
  const labels: Label[] = activeLabels(store).filter((l) => matchesText(l.name, query));
  return (
    <Command.Group heading="Labels" className={GROUP}>
      {labels.map((l) => (
        <Row
          key={l.id}
          value={`label:${l.id}`}
          checked={on?.has(l.id) ?? false}
          checkedLabel="applied"
          onSelect={() =>
            applyToIssues(client, [issue], (i) => [
              store.labelIds.get(i.id)?.has(l.id) ? { kind: "issue.removeLabel", issueId: i.id, labelId: l.id } : { kind: "issue.addLabel", issueId: i.id, labelId: l.id },
            ])
          }
        >
          <span aria-hidden className="mx-1 size-2 shrink-0 rounded-[1px]" style={{ background: swatchColor(l.color) }} />
          <span className="min-w-0 truncate">{l.name}</span>
        </Row>
      ))}
    </Command.Group>
  );
});
