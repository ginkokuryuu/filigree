// The field pickers (UI layout spec §3–§5): status, priority, assignee and labels, opened in place on a
// list row, a board card, the issue page and the bulk bar. Each takes the issues it changes (one, or the
// selection) and renders its own trigger. Changes are optimistic; `applyToIssues` sends one transaction per
// project (decision 0004: one scope per transaction) of at most `TX_MAX_OPS` ops (`BULK_TX_MAX_ISSUES` issues) each.
//
// Each picker mounts its menu on demand (Task 2.8): until a mouse enters its trigger, or a click, a tap, a key or
// the keymap (S, P, A, L) opens it, it is one plain button with the same look, name and popup semantics. A list
// page shows a few dozen rows of four pickers each, and mounting every Radix menu up front cost more than a page
// change has (one frame; two for a 10,000-issue list).
import {
  can,
  canSeeProject,
  LABEL_COLORS,
  labelNameKey,
  type IssuePatch,
  type Label,
  type LabelColor,
  type Member,
  type Priority,
} from "@filigree/domain";
import { TX_MAX_OPS, type Op } from "@filigree/sync";
import { Check, Plus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { MemberAvatar } from "@/components/member-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { PRIORITY_LABELS, PRIORITY_ORDER } from "@/lib/display";
import { byOrder, entryLook, legendOf, WORKFLOW, type StateEntry } from "@/lib/issue-groups";
import { swatchColor } from "@/lib/legend";
import { useWorkspace, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import type { PickerField } from "@/components/shortcuts";
import { uuidv7 } from "@/sync/sync-client";
import type { IssueView, WorkspaceStore } from "@/store/workspace-store";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

// --- changes ---

/**
 * Sends `opsOf(issue)` for every issue: grouped by project (one scope per transaction), in transactions
 * of at most `TX_MAX_OPS` ops (`BULK_TX_MAX_ISSUES` issues at one op each: the measured CPU cap of one commit
 * event, which the server enforces). An issue's ops never straddle two transactions. Each transaction is
 * atomic within its project; together they are not. Returns the transactions sent.
 */
export function applyToIssues(client: WorkspaceRuntime["client"], issues: readonly IssueView[], opsOf: (issue: IssueView) => Op[]): number {
  const byProject = new Map<string, IssueView[]>();
  for (const issue of issues) {
    let list = byProject.get(issue.projectId);
    if (list === undefined) byProject.set(issue.projectId, (list = []));
    list.push(issue);
  }
  let sent = 0;
  try {
    for (const list of byProject.values()) {
      let ops: Op[] = [];
      const flush = () => {
        if (ops.length === 0) return;
        client.mutate(ops);
        sent++;
        ops = [];
      };
      for (const issue of list) {
        const next = opsOf(issue);
        if (ops.length + next.length > TX_MAX_OPS) flush();
        ops.push(...next);
      }
      flush();
    }
  } catch (e) {
    toast.error(`The change couldn't be made: ${e instanceof Error ? e.message : String(e)}`);
  }
  return sent;
}

/** An `issue.update` of `patch` for each issue whose fields it changes. */
export function patchIssues(client: WorkspaceRuntime["client"], issues: readonly IssueView[], patch: IssuePatch): void {
  applyToIssues(client, issues, (issue) => {
    const changes = Object.entries(patch).some(([field, value]) => issue[field as keyof IssueView] !== value);
    return changes ? [{ kind: "issue.update", issueId: issue.id, patch }] : [];
  });
}

/** Whether the user may change issues (viewers may not; the server rejects them anyway). */
export function canEditIssues(store: WorkspaceStore, userId: string): boolean {
  const role = store.members.get(userId)?.role;
  return role !== undefined && can(role, "issue.write");
}

/**
 * Set on a deleted issue's page (Task 3.8): it shows read-only, whatever the user's role, since the server takes no op
 * on a deleted issue but `issue.restore`. Every control that reads `useCanEdit` under it stays shut.
 */
export const ReadOnlyIssue = createContext(false);

/** Whether the signed-in user may change issues (here: false on a deleted issue's page). */
export function useCanEdit(): boolean {
  const { store, user } = useWorkspace();
  const readOnly = useContext(ReadOnlyIssue);
  return !readOnly && canEditIssues(store, user.id);
}

// --- opening a picker from the keymap (S, P, A, L) ---

/** Each mounted picker's trigger, and the function that opens it. */
const openers = new WeakMap<Element, () => void>();

/** Registers the picker whose trigger the returned ref is on, so the keymap can open it. */
function usePickerOpener(open: () => void) {
  const trigger = useRef<HTMLButtonElement>(null);
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => {
    const el = trigger.current;
    if (el === null) return;
    openers.set(el, () => latest.current());
    return () => void openers.delete(el);
  }, []);
  return trigger;
}

/** Whether an element is laid out (a picker in a hidden column, or in the other layout's panel, is not). */
const laidOut = (el: Element) => el.getClientRects().length > 0;

/**
 * Opens the `field` picker of an issue where it is on screen: in its list row, its board card or its
 * properties panel (one holding the focus first). `missing` when no picker for the field is shown there (the
 * column is hidden, or the page has none); `disabled` when the user may not change the issue.
 */
export function openPickerOn(issueId: string, field: PickerField): "opened" | "disabled" | "missing" {
  const id = CSS.escape(issueId);
  const scopes = [...document.querySelectorAll(`[data-issue-id="${id}"], [data-card-id="${id}"], [data-properties-for="${id}"]`)];
  const focus = document.activeElement;
  scopes.sort((a, b) => Number(b.contains(focus)) - Number(a.contains(focus)));
  const triggers = scopes.flatMap((scope) => [...scope.querySelectorAll<HTMLButtonElement>(`[data-picker="${field}"]`)]).filter(laidOut);
  if (triggers.length === 0) return "missing";
  const trigger = triggers.find((t) => !t.disabled && openers.has(t));
  if (trigger === undefined) return "disabled";
  openers.get(trigger)!();
  return "opened";
}

// --- shared pieces ---

/** A picker's trigger: an icon (or a short value) button, quiet on the sheet, with its field in its name. */
export const PICKER_TRIGGER =
  "relative z-10 inline-flex min-w-0 items-center gap-1.5 rounded-sm outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring disabled:pointer-events-none data-[state=open]:bg-muted before:absolute before:-inset-1 before:content-[''] pointer-coarse:before:-inset-3";

/** The workflow-state entries the issues can move to: one project's states, or the merged entries of several. */
function stateEntries(store: WorkspaceStore, issues: readonly IssueView[]): StateEntry[] {
  const projects = new Set(issues.map((i) => i.projectId));
  const states = [...store.workflowStates.values()].filter((s) => projects.has(s.projectId));
  return legendOf(states, []).sort(byOrder(WORKFLOW));
}

/** The members who can see every project of these issues, by name. */
export function assignableMembers(store: WorkspaceStore, issues: readonly IssueView[]): Member[] {
  const projects = [...new Set(issues.map((i) => i.projectId))].map((id) => store.projects.get(id)).filter((p) => p !== undefined);
  const membersOf = new Map<string, Set<string>>();
  for (const pm of store.projectMembers.values()) {
    let set = membersOf.get(pm.projectId);
    if (set === undefined) membersOf.set(pm.projectId, (set = new Set()));
    set.add(pm.userId);
  }
  return [...store.members.values()]
    .filter((m) => projects.every((p) => canSeeProject(m, p, membersOf.get(p.id) ?? new Set())))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The one value every issue shares, or undefined when they differ. */
function shared<T>(issues: readonly IssueView[], read: (i: IssueView) => T): T | undefined {
  const first = issues[0];
  if (first === undefined) return undefined;
  const value = read(first);
  return issues.every((i) => read(i) === value) ? value : undefined;
}

const MIXED = "\u0000mixed";
const UNASSIGNED = "\u0000none";

interface PickerProps {
  issues: readonly IssueView[];
  /** The trigger's content; the trigger itself is a button with the picker's accessible name. */
  children: ReactNode;
  /** The trigger's accessible name ("Status: Todo"). */
  label: string;
  className?: string;
  align?: "start" | "center" | "end";
  disabled?: boolean;
}

// --- mounting a picker on demand ---

/**
 * What woke a picker's menu: a mouse entering its trigger (mounted closed, ready for the press that follows), or
 * a press, a tap, a click, a key or the keymap (mounted open). `focused`: the sleeping trigger had the focus,
 * so the menu's trigger, which replaces it, takes it back.
 */
interface Wake {
  open: boolean;
  focused: boolean;
}

interface MenuProps extends PickerProps {
  wake: Wake;
}

/** A closed menu whose sleeping trigger had the focus: its own trigger takes the focus back, once, on mount. */
function useWakeFocus(trigger: RefObject<HTMLButtonElement | null>, wake: Wake) {
  useLayoutEffect(() => {
    if (wake.focused && !wake.open && document.activeElement !== trigger.current) trigger.current?.focus({ preventScroll: true });
    // Once, on mount: later focus moves are the user's.
  }, []);
}

/**
 * The picker before its menu mounts: a plain button with the menu trigger's look, name and popup semantics
 * (closed). It is never swapped on focus, so an activation (a screen reader's or voice control's click, which
 * focuses then clicks) lands on it and opens the menu. A mouse entering it mounts the menu closed, so the mouse's
 * own press reaches Radix's trigger; a mouse press that beats that render opens it. Touch and pen open on the tap's
 * click, never on the press, so a pan that starts on a chip scrolls. Enter, Space (and ↓ for a menu) and the
 * keymap (S, P, A, L) open it too.
 */
function SleepingTrigger({
  field,
  popup,
  label,
  className,
  disabled,
  children,
  onWake,
}: {
  field: PickerField;
  /** A menu (Radix opens it on a press and on Enter, Space, ↓), or the labels' dialog (on click, Enter, Space). */
  popup: "menu" | "dialog";
  label: string;
  className?: string | undefined;
  disabled?: boolean | undefined;
  children: ReactNode;
  onWake: (wake: Wake) => void;
}) {
  const wake = (open: boolean) => onWake({ open, focused: document.activeElement === trigger.current });
  const trigger = usePickerOpener(() => wake(true));
  const menu = popup === "menu";
  return (
    <button
      ref={trigger}
      type="button"
      data-picker={field}
      aria-label={label}
      aria-haspopup={popup}
      aria-expanded={false}
      data-state="closed"
      data-disabled={menu && disabled ? "" : undefined}
      disabled={disabled}
      className={cn(PICKER_TRIGGER, className)}
      onPointerEnter={(e) => {
        if (e.pointerType === "mouse") wake(false);
      }}
      // A mouse press that lands before the hover's render opens it at once: its click would reach no trigger,
      // since this button is gone by then.
      onPointerDown={(e) => {
        if (e.pointerType !== "mouse" || e.button !== 0 || e.ctrlKey) return;
        e.preventDefault();
        wake(true);
      }}
      onClick={() => wake(true)}
      onKeyDown={(e) => {
        if ((menu ? ["Enter", " ", "ArrowDown"] : ["Enter", " "]).includes(e.key)) {
          e.preventDefault();
          wake(true);
        }
      }}
    >
      {children}
    </button>
  );
}

/** A picker that renders `SleepingTrigger` until something wakes it, then `Menu` in its place, for good. */
function onDemand(field: PickerField, popup: "menu" | "dialog", Menu: ComponentType<MenuProps>) {
  function Picker(props: PickerProps) {
    const [wake, setWake] = useState<Wake | null>(null);
    if (wake !== null) return <Menu {...props} wake={wake} />;
    return (
      <SleepingTrigger
        field={field}
        popup={popup}
        label={props.label}
        className={props.className}
        disabled={props.disabled}
        // Wakes batched into one render (a hover, then the press that beat its render): an open one wins.
        onWake={(next) => setWake((w) => (w === null ? next : { open: w.open || next.open, focused: w.focused || next.focused }))}
      >
        {props.children}
      </SleepingTrigger>
    );
  }
  Picker.displayName = `OnDemand(${field})`;
  return Picker;
}

// --- status ---

const StatusMenu = observer(function StatusMenu({ issues, children, label, className, align = "start", disabled, wake }: MenuProps) {
  const { store, client } = useWorkspace();
  const [open, setOpen] = useState(wake.open);
  const trigger = usePickerOpener(() => setOpen(true));
  useWakeFocus(trigger, wake);
  const entries = open ? stateEntries(store, issues) : [];
  const entryOf = (issue: IssueView) => entries.find((e) => e.states.some((s) => s.id === issue.stateId))?.id;
  const value = open ? (shared(issues, entryOf) ?? MIXED) : MIXED;
  const choose = (entryId: string) => {
    const entry = entries.find((e) => e.id === entryId);
    if (entry === undefined) return;
    applyToIssues(client, issues, (issue) => {
      const state = entry.states.find((s) => s.projectId === issue.projectId);
      return state === undefined || state.id === issue.stateId ? [] : [{ kind: "issue.update", issueId: issue.id, patch: { stateId: state.id } }];
    });
  };
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger ref={trigger} data-picker="status" aria-label={label} title={label} disabled={disabled} className={cn(PICKER_TRIGGER, className)}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-52" align={align} onClick={(e) => e.stopPropagation()}>
        <DropdownMenuLabel>Status</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={value} onValueChange={choose}>
          {entries.map((e) => (
            <DropdownMenuRadioItem key={e.id} value={e.id}>
              <StatusIcon category={e.category} {...entryLook(store, e)} />
              <span className="truncate">{e.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

// --- priority ---

const PriorityMenu = observer(function PriorityMenu({ issues, children, label, className, align = "start", disabled, wake }: MenuProps) {
  const { client } = useWorkspace();
  const current = shared(issues, (i) => i.priority);
  const [open, setOpen] = useState(wake.open);
  const trigger = usePickerOpener(() => setOpen(true));
  useWakeFocus(trigger, wake);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger ref={trigger} data-picker="priority" aria-label={label} disabled={disabled} className={cn(PICKER_TRIGGER, className)}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-44" align={align} onClick={(e) => e.stopPropagation()}>
        <DropdownMenuLabel>Priority</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={current === undefined ? MIXED : String(current)}
          onValueChange={(v) => patchIssues(client, issues, { priority: Number(v) as Priority })}
        >
          {PRIORITY_ORDER.map((p) => (
            <DropdownMenuRadioItem key={p} value={String(p)}>
              <PriorityIcon priority={p} />
              {PRIORITY_LABELS[p]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

// --- assignee ---

const AssigneeMenu = observer(function AssigneeMenu({ issues, children, label, className, align = "end", disabled, wake }: MenuProps) {
  const { store, client } = useWorkspace();
  const [open, setOpen] = useState(wake.open);
  const trigger = usePickerOpener(() => setOpen(true));
  useWakeFocus(trigger, wake);
  const members = open ? assignableMembers(store, issues) : [];
  const current = shared(issues, (i) => i.assigneeId);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger ref={trigger} data-picker="assignee" aria-label={label} disabled={disabled} className={cn(PICKER_TRIGGER, className)}>
        {children}
      </DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-80 w-60" align={align} onClick={(e) => e.stopPropagation()}>
        <DropdownMenuLabel>Assignee</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={current === undefined ? MIXED : (current ?? UNASSIGNED)}
          onValueChange={(id) => patchIssues(client, issues, { assigneeId: id === UNASSIGNED ? null : id })}
        >
          <DropdownMenuRadioItem value={UNASSIGNED}>
            <MemberAvatar name={null} className="size-5" />
            Unassigned
          </DropdownMenuRadioItem>
          {members.map((m) => (
            <DropdownMenuRadioItem key={m.userId} value={m.userId}>
              <MemberAvatar name={m.name} image={m.image} className="size-5" />
              <span className="truncate">{m.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

// --- labels ---

/** The active labels, by name. */
export function activeLabels(store: WorkspaceStore): Label[] {
  return [...store.labels.values()].filter((l) => l.archivedAt === null).sort((a, b) => a.name.localeCompare(b.name));
}

/** A new label's colour: the first key (grey last) no label uses yet, else the keys in turn. */
export function nextLabelColor(labels: readonly Label[]): LabelColor {
  const used = new Set(labels.map((l) => l.color));
  const keys: readonly LabelColor[] = [...LABEL_COLORS.filter((k) => k !== "grey"), "grey"];
  return keys.find((k) => !used.has(k)) ?? keys[labels.length % keys.length]!;
}

/**
 * A label's chip: an 8px swatch before ink text on the field ground (the chip contrast rule). `pending`: added
 * by a change the server has not confirmed yet (the `unconfirmed` underline on the name).
 */
export function LabelChip({ label, className, pending = false }: { label: Pick<Label, "name" | "color">; className?: string; pending?: boolean }) {
  return (
    <span className={cn("label-chip min-w-0", className)}>
      <span aria-hidden className="size-2 shrink-0 rounded-[1px]" style={{ background: swatchColor(label.color) }} />
      <span className={cn("truncate", pending && "unconfirmed")}>{label.name}</span>
    </span>
  );
}

/**
 * The label picker: a search field over the workspace's labels (a combobox; arrow keys move, Enter
 * toggles), each checked when every issue has it. When no label has the typed name, it offers
 * **Create label "…"**, which creates the label (`label.create`) and applies it.
 */
const LabelMenu = observer(function LabelMenu({ issues, children, label, className, align = "start", disabled, wake }: MenuProps) {
  const { store, client } = useWorkspace();
  const [open, setOpen] = useState(wake.open);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const onOpenChange = (o: boolean) => {
    setOpen(o);
    setQuery("");
    setActive(0);
  };
  const trigger = usePickerOpener(() => onOpenChange(true));
  useWakeFocus(trigger, wake);
  const labels = open ? activeLabels(store) : [];
  const key = labelNameKey(query);
  const matches = key === "" ? labels : labels.filter((l) => labelNameKey(l.name).includes(key));
  const exact = key !== "" && labels.some((l) => labelNameKey(l.name) === key);
  const name = query.trim().normalize("NFC");
  const canCreate = name !== "" && name.length <= 50 && !exact;
  const options = matches.length + (canCreate ? 1 : 0);
  const at = Math.min(active, Math.max(0, options - 1));

  const has = (labelId: string) => issues.filter((i) => store.labelIds.get(i.id)?.has(labelId) ?? false).length;
  const toggle = (labelId: string) => {
    const all = has(labelId) === issues.length;
    applyToIssues(client, issues, (issue) => {
      const on = store.labelIds.get(issue.id)?.has(labelId) ?? false;
      if (all) return on ? [{ kind: "issue.removeLabel", issueId: issue.id, labelId }] : [];
      return on ? [] : [{ kind: "issue.addLabel", issueId: issue.id, labelId }];
    });
  };
  const create = () => {
    const labelId = uuidv7();
    try {
      client.mutate([{ kind: "label.create", labelId, name, color: nextLabelColor([...store.labels.values()]) }]);
    } catch (e) {
      toast.error(`The label couldn't be created: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    applyToIssues(client, issues, (issue) => [{ kind: "issue.addLabel", issueId: issue.id, labelId }]);
    setQuery("");
  };
  const pick = (i: number) => {
    const match = matches[i];
    if (match !== undefined) toggle(match.id);
    else if (canCreate) create();
  };

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger ref={trigger} data-picker="labels" aria-label={label} disabled={disabled} className={cn(PICKER_TRIGGER, className)}>
        {children}
      </PopoverTrigger>
      <PopoverContent align={align} className="w-64 gap-0 p-1" onClick={(e) => e.stopPropagation()}>
        <input
          role="combobox"
          aria-label="Labels"
          aria-expanded
          aria-controls={listId}
          aria-activedescendant={options > 0 ? `${listId}-${at}` : undefined}
          autoFocus
          placeholder="Find or create a label…"
          value={query}
          maxLength={50}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (options > 0) setActive((at + (e.key === "ArrowDown" ? 1 : options - 1)) % options);
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (options > 0) pick(at);
            }
          }}
          className="mb-1 h-9 w-full rounded-sm border-b border-border bg-transparent px-2 text-sm outline-none placeholder:text-muted-foreground pointer-coarse:h-11 md:text-sm"
        />
        <div id={listId} role="listbox" aria-label="Labels" aria-multiselectable className="flex max-h-64 flex-col overflow-y-auto">
          {matches.map((l, i) => {
            const count = has(l.id);
            const checked = count === issues.length && count > 0;
            return (
              <div
                key={l.id}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={checked}
                onMouseDown={(e) => e.preventDefault()}
                onMouseMove={() => setActive(i)}
                onClick={() => pick(i)}
                className={cn(
                  "flex h-8 cursor-default items-center gap-2 rounded-sm px-2 text-sm select-none pointer-coarse:h-11",
                  i === at && "bg-accent",
                )}
              >
                <span aria-hidden className="size-2 shrink-0 rounded-[1px]" style={{ background: swatchColor(l.color) }} />
                <span className="min-w-0 flex-1 truncate">{l.name}</span>
                {checked ? (
                  <Check aria-hidden className="size-4" />
                ) : count > 0 ? (
                  <span className="text-xs text-ink-2 tabular-nums">{count}</span>
                ) : null}
              </div>
            );
          })}
          {canCreate && (
            <div
              id={`${listId}-${matches.length}`}
              role="option"
              aria-selected={false}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => setActive(matches.length)}
              onClick={() => pick(matches.length)}
              className={cn(
                "flex h-8 cursor-default items-center gap-2 rounded-sm px-2 text-sm select-none pointer-coarse:h-11",
                at === matches.length && "bg-accent",
              )}
            >
              <Plus aria-hidden className="size-4 text-ink-2" />
              <span className="min-w-0 truncate">Create label "{name}"</span>
            </div>
          )}
          {options === 0 && <p className="px-2 py-2 text-sm text-ink-2">No labels yet. Type a name to create one.</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
});

/** The labels of one issue, as chips: at most `max`, then `+n` in the same chip (§3). */
export const IssueLabels = observer(function IssueLabels({
  issueId,
  max = 2,
  pendingIds,
}: {
  issueId: string;
  max?: number;
  /** Labels a change the server has not confirmed adds: their chips carry the `unconfirmed` underline. */
  pendingIds?: ReadonlySet<string>;
}) {
  const { store } = useWorkspace();
  const ids = store.labelIds.get(issueId);
  const labels = [...(ids ?? [])]
    .map((id) => store.labels.get(id))
    .filter((l): l is Label => l !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name));
  if (labels.length === 0) return null;
  const shown = labels.slice(0, max);
  const more = labels.length - shown.length;
  return (
    <span className="flex min-w-0 items-center gap-1">
      {shown.map((l) => (
        <LabelChip key={l.id} label={l} className="max-w-32" pending={pendingIds?.has(l.id) ?? false} />
      ))}
      {more > 0 && <span className="label-chip tabular-nums">+{more}</span>}
    </span>
  );
});

export const StatusPicker = onDemand("status", "menu", StatusMenu);
export const PriorityPicker = onDemand("priority", "menu", PriorityMenu);
export const AssigneePicker = onDemand("assignee", "menu", AssigneeMenu);
export const LabelPicker = onDemand("labels", "dialog", LabelMenu);
