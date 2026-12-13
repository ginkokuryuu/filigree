// A board card (UI layout spec §4): status symbol, key and assignee; the title in at most two lines; the
// priority and label chips. Hidden properties follow the Display menu. The card is a link to the issue
// (the link's box covers it); its pickers sit above that. On the field ground with a hairline and no
// shadow (DESIGN.md, the Overlays-Only Rule); the drag overlay is the one card that floats. In manual order
// the card has a Move menu (to top, up, down, to bottom) and Alt+↑/↓ (Alt+Home, Alt+End) move it while its
// link has focus: the keyboard and single-pointer alternative to dragging (WCAG 2.1.1, 2.5.7).
import { Link } from "@tanstack/react-router";
import type { CardMove } from "@filigree/domain";
import { ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpToLine, Ellipsis } from "lucide-react";
import { observer } from "mobx-react-lite";
import type { KeyboardEvent } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MemberAvatar } from "@/components/member-avatar";
import { PRIORITY_LABELS, type DisplayProperty } from "@/lib/display";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { issueKeyLabel, issueParam } from "./issue-row";
import { AssigneePicker, IssueLabels, LabelPicker, PICKER_TRIGGER, PriorityPicker, StatusPicker, useCanEdit } from "./pickers";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

export const BoardCard = observer(function BoardCard({
  issueId,
  properties,
  selection,
  overlay = false,
  onMove,
  canMove,
}: {
  issueId: string;
  properties: readonly DisplayProperty[];
  selection?: Selection;
  /** The drag overlay's copy: no link, no pickers, the overlay shadow. */
  overlay?: boolean;
  /** Manual order: moves the card within its column; `canMove` says which moves change anything. */
  onMove?: ((move: CardMove) => void) | undefined;
  canMove?: { up: boolean; down: boolean } | undefined;
}) {
  const { workspace, store } = useWorkspace();
  const canEdit = useCanEdit() && !overlay;
  const issue = store.issues.get(issueId);
  if (issue === undefined) return null;
  const project = store.projects.get(issue.projectId);
  const state = store.workflowStates.get(issue.stateId);
  const assignee = issue.assigneeId === null ? undefined : store.members.get(issue.assigneeId);
  const key = issueKeyLabel(issue, project?.key);
  const has = (p: DisplayProperty) => properties.includes(p);
  const hasLabels = has("labels") && (store.labelIds.get(issue.id)?.size ?? 0) > 0;
  const selected = selection?.isSelected(issue.id) ?? false;
  const focused = selection?.isFocused(issue.id) ?? false;
  const movable = onMove !== undefined && !overlay;
  const up = canMove?.up ?? false;
  const down = canMove?.down ?? false;

  /** Alt+↑/↓ (and Alt+Home/End) on the card's link: the same moves as the menu. Focus stays on the link. */
  const onKeyDown = (e: KeyboardEvent) => {
    if (!movable || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const move: CardMove | null =
      e.key === "ArrowUp" ? "up" : e.key === "ArrowDown" ? "down" : e.key === "Home" ? "top" : e.key === "End" ? "bottom" : null;
    if (move === null) return;
    e.preventDefault();
    if ((move === "up" || move === "top") && !up) return;
    if ((move === "down" || move === "bottom") && !down) return;
    onMove(move);
    // The card keeps its DOM node (keyed by id) at its new place: keep it in view.
    const card = e.currentTarget;
    requestAnimationFrame(() => card.scrollIntoView({ block: "nearest" }));
  };

  return (
    <article
      onKeyDown={onKeyDown}
      data-card-id={issue.id}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      className={cn(
        "group/card relative flex flex-col gap-1.5 rounded-md border bg-field px-3 py-2.5 text-sm transition-colors",
        "hover:border-ink-3 has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-1 has-[a:focus-visible]:outline-ring",
        "data-selected:bg-[color-mix(in_srgb,var(--field),var(--water)_10%)] data-focused:outline-2 data-focused:-outline-offset-1 data-focused:outline-ring",
        overlay && "cursor-grabbing border-ink-3 shadow-overlay",
      )}
    >
      <div className="flex h-5 items-center gap-2">
        <StatusPicker issues={[issue]} label={`Status: ${state?.name ?? "unknown"}`} disabled={!canEdit} className="size-4 justify-center">
          <StatusIcon category={state?.category} />
        </StatusPicker>
        {has("key") && <span className={cn("key-ref text-xs text-ink-2", issue.key === null && "unconfirmed")}>{key}</span>}
        {movable && (
          <DropdownMenu>
            <DropdownMenuTrigger
              aria-label={`Move ${key}`}
              className={cn(
                PICKER_TRIGGER,
                "ml-auto size-5 justify-center text-ink-2 opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100",
              )}
            >
              <Ellipsis aria-hidden className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52" onClick={(e) => e.stopPropagation()}>
              <DropdownMenuLabel>Move</DropdownMenuLabel>
              <DropdownMenuItem disabled={!up} onSelect={() => onMove("top")}>
                <ArrowUpToLine aria-hidden />
                Move to top
                <DropdownMenuShortcut>Alt Home</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!up} onSelect={() => onMove("up")}>
                <ArrowUp aria-hidden />
                Move up
                <DropdownMenuShortcut>Alt ↑</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!down} onSelect={() => onMove("down")}>
                <ArrowDown aria-hidden />
                Move down
                <DropdownMenuShortcut>Alt ↓</DropdownMenuShortcut>
              </DropdownMenuItem>
              <DropdownMenuItem disabled={!down} onSelect={() => onMove("bottom")}>
                <ArrowDownToLine aria-hidden />
                Move to bottom
                <DropdownMenuShortcut>Alt End</DropdownMenuShortcut>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
        {has("assignee") && (
          <AssigneePicker
            issues={[issue]}
            label={`Assignee: ${assignee?.name ?? "unassigned"}`}
            disabled={!canEdit}
            className={cn("size-5 rounded-full", !movable && "ml-auto")}
          >
            <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} className="size-5" />
          </AssigneePicker>
        )}
      </div>
      {overlay ? (
        <span className="line-clamp-2 leading-5">{issue.title}</span>
      ) : (
        <Link
          to="/w/$slug/issue/$key"
          params={{ slug: workspace.slug, key: issueParam(issue) }}
          aria-label={`${key} ${issue.title}`}
          draggable={false}
          className="line-clamp-2 leading-5 outline-none after:absolute after:inset-0 after:content-['']"
        >
          {issue.title}
        </Link>
      )}
      {(has("priority") || hasLabels) && (
        <div className="flex min-h-5 items-center gap-1.5">
          {has("priority") && (
            <PriorityPicker issues={[issue]} label={`Priority: ${PRIORITY_LABELS[issue.priority]}`} disabled={!canEdit} className="size-4 justify-center">
              <PriorityIcon priority={issue.priority} />
            </PriorityPicker>
          )}
          {hasLabels && (
            <LabelPicker issues={[issue]} label="Labels" disabled={!canEdit} className="min-w-0">
              <IssueLabels issueId={issue.id} />
            </LabelPicker>
          )}
        </div>
      )}
    </article>
  );
});
