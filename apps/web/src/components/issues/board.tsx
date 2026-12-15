// The board (UI layout spec §4): one 320px column per workflow state, in workflow order, 16px apart; the
// board scrolls sideways and each column scrolls (virtualized) on its own. Dragging a card to another
// column changes its state (one `issue.update`); in manual order, a drop also places it between its new
// neighbours (`sortOrder`, the midpoint; a rebalance of at most 50 neighbours when the gap runs out). In
// manual order a card also moves from its menu (Move to top, up, down, to bottom) and with Alt+↑/↓ (Alt+Home,
// Alt+End) on the focused card, the keyboard and single-pointer alternative to dragging (WCAG 2.1.1, 2.5.7),
// writing the same `sortOrder`. Placements are planned against the whole column, so cards a filter hides
// keep their places relative to the others.
import {
  DndContext,
  DragOverlay,
  PointerSensor,
  pointerWithin,
  rectIntersection,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type CollisionDetection,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core";
import { compareManual, moveIndex, planDrop, type CardMove, type WorkflowState } from "@filigree/domain";
import type { Op } from "@filigree/sync";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Plus } from "lucide-react";
import { reaction } from "mobx";
import { observer } from "mobx-react-lite";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { overlayOpen, useShortcutLayer } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import type { IssueDisplay, IssueGroup } from "@/lib/display";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";
import { BoardCard } from "./board-card";
import { bulkBarSpace } from "./bulk-bar";
import { useCanEdit } from "./pickers";
import { StatusIcon } from "./status-icon";
import { OVERSCAN } from "./virtual-issue-list";

/** A card's first guess before it is measured: three lines of content and its 8px gap. */
const CARD_ESTIMATE_PX = 96;
const COLUMN_PREFIX = "col:";
const CARD_PREFIX = "card:";

/** Where a drag would drop: a column and the index among its cards (the dragged card left out). */
interface DropTarget {
  groupId: string;
  index: number;
}

/** Cards win over the column under them; the column takes a drop on its empty space. */
const collisions: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  const hits = within.length > 0 ? within : rectIntersection(args);
  const card = hits.find((h) => String(h.id).startsWith(CARD_PREFIX));
  return card ? [card] : hits.filter((h) => String(h.id).startsWith(COLUMN_PREFIX)).slice(0, 1);
};

const DraggableCard = observer(function DraggableCard({
  issueId,
  groupId,
  display,
  selection,
  disabled,
  onMove,
  canMove,
}: {
  issueId: string;
  groupId: string;
  display: IssueDisplay;
  selection: Selection;
  disabled: boolean;
  /** Manual order: the card's moves within its column (its menu and Alt+arrows), with what is possible. */
  onMove?: ((move: CardMove) => void) | undefined;
  canMove?: { up: boolean; down: boolean } | undefined;
}) {
  const drag = useDraggable({ id: issueId, data: { groupId }, disabled });
  const drop = useDroppable({ id: `${CARD_PREFIX}${issueId}`, data: { groupId, issueId } });
  return (
    <div
      ref={(node) => {
        drag.setNodeRef(node);
        drop.setNodeRef(node);
      }}
      {...drag.listeners}
      className={cn("touch-manipulation", drag.isDragging && "opacity-(--drag-source)")}
    >
      <BoardCard issueId={issueId} properties={display.properties} selection={selection} onMove={onMove} canMove={canMove} />
    </div>
  );
});

const Column = observer(function Column({
  group,
  display,
  selection,
  target,
  draggingId,
  canEdit,
  onNewIssue,
  onMove,
  hint,
}: {
  group: IssueGroup;
  display: IssueDisplay;
  selection: Selection;
  target: DropTarget | null;
  draggingId: string | null;
  canEdit: boolean;
  onNewIssue?: (group: IssueGroup) => void;
  /** Manual order: moves a card of this column. */
  onMove?: ((issueId: string, move: CardMove) => void) | undefined;
  /** While a drag in its own column can change nothing (not manual order): say how to place cards by hand. */
  hint: boolean;
}) {
  const { store } = useWorkspace();
  const scroller = useRef<HTMLDivElement>(null);
  const { setNodeRef, isOver } = useDroppable({ id: `${COLUMN_PREFIX}${group.groupId}`, data: { groupId: group.groupId } });
  const ids = group.issueIds;
  // The bulk bar floats over the columns' ends: a card J/K (or Tab) reveals stops above it (WCAG 2.4.11).
  const barSpace = bulkBarSpace.get();
  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => CARD_ESTIMATE_PX,
    getItemKey: (i) => ids[i]!,
    overscan: OVERSCAN,
    scrollPaddingEnd: barSpace,
    paddingEnd: barSpace,
  });
  // J/K (shortcuts.ts) moved the focus to a card of this column: scroll it in and focus its link, which
  // also brings the column into view on a board scrolled sideways.
  const idsRef = useRef(ids);
  idsRef.current = ids;
  useEffect(
    () =>
      reaction(
        () => selection.revealRequest,
        () => {
          const id = selection.focusedId;
          const index = id === null ? -1 : idsRef.current.indexOf(id);
          if (id === null || index < 0) return;
          virtualizer.scrollToIndex(index, { align: "auto" });
          const focus = (tries: number) => {
            const link = scroller.current?.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"] a[href]`);
            // Never from under an overlay opened meanwhile (Mod+K straight after J).
            if (overlayOpen()) return;
            if (link) link.focus();
            else if (tries > 0) requestAnimationFrame(() => focus(tries - 1));
          };
          requestAnimationFrame(() => focus(5));
        },
      ),
    [selection, virtualizer],
  );
  const headingId = `board-col-${group.groupId.replace(/[^a-z0-9]+/gi, "-")}`;
  // The drop line: before the card at `index` among the others (the dragged one left out), or after the last.
  const others = draggingId === null ? ids : ids.filter((id) => id !== draggingId);
  const lineBefore = target?.groupId === group.groupId ? (others[target.index] ?? null) : undefined;
  const lineAtEnd = target?.groupId === group.groupId && lineBefore === null;

  return (
    <section
      ref={setNodeRef}
      aria-labelledby={headingId}
      data-column-id={group.groupId}
      className={cn("flex w-column shrink-0 flex-col rounded-md bg-group", isOver && "outline-1 -outline-offset-1 outline-rule")}
    >
      <header className="relative flex h-group shrink-0 items-center gap-2.5 pr-1.5 pl-3 pointer-coarse:h-touch">
        <StatusIcon category={group.category} {...store.stateLook(group.stateId ?? "")} className="size-[15px]" />
        <h2 id={headingId} className="flex min-w-0 items-center gap-2 text-sm font-bold">
          <span className="truncate">{group.label}</span>
          <span className="font-normal text-ink-2 tabular-nums">{ids.length}</span>
        </h2>
        {onNewIssue !== undefined && canEdit && (
          <Button variant="ghost" size="icon-sm" aria-label={`New issue in ${group.label}`} onClick={() => onNewIssue(group)} className="ml-auto text-ink-2">
            <Plus aria-hidden />
          </Button>
        )}
        {/* Over the top of the list, under the header: in the flow it would push the cards down mid-drag. */}
        {hint && (
          <p className="pointer-events-none absolute inset-x-0 top-full z-10 -mt-1 bg-group px-3 pb-2 text-xs text-ink-2">
            Order by Manual (Display) to place cards by hand.
          </p>
        )}
      </header>
      <div ref={scroller} role="list" aria-labelledby={headingId} style={{ scrollPaddingBottom: barSpace }} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <div className="relative w-full" style={{ height: Math.max(virtualizer.getTotalSize(), 48) }}>
          {virtualizer.getVirtualItems().map((v) => {
            const id = ids[v.index]!;
            return (
              <div
                key={v.key}
                role="listitem"
                data-index={v.index}
                ref={virtualizer.measureElement}
                className="absolute top-0 left-0 w-full pb-2"
                style={{ transform: `translateY(${v.start}px)` }}
              >
                {lineBefore === id && <div aria-hidden className="absolute -top-[5px] right-0 left-0 h-0.5 rounded-full bg-(--drop)" />}
                <DraggableCard
                  issueId={id}
                  groupId={group.groupId}
                  display={display}
                  selection={selection}
                  disabled={!canEdit}
                  onMove={onMove === undefined ? undefined : (move) => onMove(id, move)}
                  canMove={onMove === undefined ? undefined : { up: v.index > 0, down: v.index < ids.length - 1 }}
                />
              </div>
            );
          })}
          {lineAtEnd && (
            <div aria-hidden className="absolute right-0 left-0 h-0.5 rounded-full bg-(--drop)" style={{ top: Math.max(0, virtualizer.getTotalSize() - barSpace - 5) }} />
          )}
        </div>
      </div>
    </section>
  );
});

export const Board = observer(function Board({
  columns,
  states,
  display,
  selection,
  label,
  onNewIssue,
}: {
  /** `groupIssues` with the board layout: one group per state legend entry. */
  columns: IssueGroup[];
  /** The page's workflow states, to find each project's state for a column. */
  states: readonly WorkflowState[];
  display: IssueDisplay;
  selection: Selection;
  label: string;
  onNewIssue?: (group: IssueGroup) => void;
}) {
  const { store, client } = useWorkspace();
  const canEdit = useCanEdit();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
  const [draggingId, setDraggingId] = useState<string | null>(null);
  const [target, setTarget] = useState<DropTarget | null>(null);
  /** The column a drag hovers that it cannot reorder (its own, outside manual order). */
  const [hintColumn, setHintColumn] = useState<string | null>(null);
  /** What the last keyboard or menu move did, for assistive tech. */
  const [announcement, setAnnouncement] = useState("");
  const manual = display.orderBy === "manual";
  const columnOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of columns) for (const id of c.issueIds) map.set(id, c.groupId);
    return map;
  }, [columns]);

  useEffect(() => {
    const seen: string[] = [];
    for (const c of columns) seen.push(...c.issueIds);
    selection.setOrder(seen);
  }, [columns, selection]);

  /** The drop target of a drag event: over a card, before or after it by the dragged card's centre; over a column's space, its end. */
  const targetOf = (e: DragOverEvent | DragEndEvent): DropTarget | null => {
    const over = e.over;
    if (over === null) return null;
    const groupId = (over.data.current as { groupId?: string } | undefined)?.groupId;
    const column = columns.find((c) => c.groupId === groupId);
    if (column === undefined) return null;
    const others = column.issueIds.filter((id) => id !== e.active.id);
    const overIssue = (over.data.current as { issueId?: string }).issueId;
    if (overIssue === undefined || overIssue === e.active.id) return { groupId: column.groupId, index: others.length };
    const at = others.indexOf(overIssue);
    const dragged = e.active.rect.current.translated;
    const below = dragged !== null && dragged.top + dragged.height / 2 > over.rect.top + over.rect.height / 2;
    return { groupId: column.groupId, index: at < 0 ? others.length : at + (below ? 1 : 0) };
  };

  const onDragStart = (e: DragStartEvent) => setDraggingId(String(e.active.id));
  const onDragOver = (e: DragOverEvent) => {
    const next = targetOf(e);
    // Outside manual order a drop in its own column changes nothing: no line there, and a hint instead.
    const own = next !== null && next.groupId === columnOf.get(String(e.active.id));
    const shown = next !== null && (manual || !own) ? next : null;
    setTarget((t) => (t?.groupId === shown?.groupId && t?.index === shown?.index ? t : shown));
    setHintColumn(own && !manual && next !== null ? next.groupId : null);
  };
  const onDragEnd = (e: DragEndEvent) => {
    const drop = targetOf(e);
    setDraggingId(null);
    setTarget(null);
    setHintColumn(null);
    if (drop === null) return;
    const issue = store.issues.get(String(e.active.id));
    if (issue === undefined) return;
    moveCard(issue, drop);
  };

  /**
   * The column's cards in manual order, filtered out ones included (every issue of the store in its states),
   * without `draggedId`, and the index among them that `index` among the shown ones means: before the shown
   * card at `index`, or just after the last shown card. A rebalance then never moves a hidden card across a
   * shown one.
   */
  const wholeColumn = (column: IssueGroup, index: number, draggedId: string): { cards: IssueView[]; index: number } => {
    const stateIds = new Set(states.filter((s) => `${s.category}:${s.name}` === column.groupId).map((s) => s.id));
    const cards = [...store.issues.values()].filter((i) => stateIds.has(i.stateId) && i.id !== draggedId).sort(compareManual);
    const shown = column.issueIds.filter((id) => id !== draggedId);
    const position = (id: string) => cards.findIndex((c) => c.id === id);
    if (index < shown.length) return { cards, index: Math.max(0, position(shown[index]!)) };
    const last = shown.at(-1);
    return { cards, index: last === undefined ? cards.length : position(last) + 1 };
  };

  /** A card's move within its column (its menu, or Alt+arrows), as a drop at its new place. */
  const move = (issueId: string, where: CardMove) => {
    const groupId = columnOf.get(issueId);
    const column = columns.find((c) => c.groupId === groupId);
    const issue = store.issues.get(issueId);
    if (column === undefined || issue === undefined) return;
    const index = moveIndex(column.issueIds, issueId, where);
    if (index === null) return;
    moveCard(issue, { groupId: column.groupId, index });
    const name = { top: "to the top", up: "up", down: "down", bottom: "to the bottom" }[where];
    setAnnouncement(`Moved ${issue.key ?? "the issue"} ${name}`);
  };

  /**
   * The keymap's board layer (shortcuts.ts): Alt+↑/↓ and Alt+Home/End move the card whose link has focus, or
   * the J/K-focused card, in manual order. The keymap ignores them while a menu is open (the card's own Move
   * menu included). The card keeps its DOM node (keyed by id) and so its focus at its new place.
   */
  const moveByKey = (where: CardMove) => {
    if (!manual || !canEdit) return false;
    const active = document.activeElement;
    const card = active instanceof Element ? active.closest<HTMLElement>("[data-card-id]") : null;
    const id = card?.dataset.cardId ?? selection.focusedId;
    if (id == null || !columnOf.has(id)) return false;
    move(id, where);
    requestAnimationFrame(() => document.querySelector(`[data-card-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "nearest" }));
  };
  useShortcutLayer({
    moveTop: () => moveByKey("top"),
    moveUp: () => moveByKey("up"),
    moveDown: () => moveByKey("down"),
    moveBottom: () => moveByKey("bottom"),
  });

  /** Moves `issue` to `drop`: a state change across columns, a placement in manual order. */
  const moveCard = (issue: IssueView, drop: DropTarget) => {
    const from = columnOf.get(issue.id);
    const column = columns.find((c) => c.groupId === drop.groupId)!;
    let stateId: string | undefined;
    if (drop.groupId !== from) {
      // The column's state in the issue's own project (columns merge same-named states across projects).
      const state = states
        .filter((s) => `${s.category}:${s.name}` === drop.groupId && s.projectId === issue.projectId)
        .sort((a, b) => a.position - b.position)[0];
      if (state === undefined) {
        toast.error(`${store.projects.get(issue.projectId)?.name ?? "This project"} has no ${column.label} state`);
        return;
      }
      stateId = state.id;
    }
    const byProject = new Map<string, Op[]>();
    const add = (projectId: string, op: Op) => {
      let ops = byProject.get(projectId);
      if (ops === undefined) byProject.set(projectId, (ops = []));
      ops.push(op);
    };
    if (manual) {
      const { cards, index } = wholeColumn(column, drop.index, issue.id);
      for (const { id, sortOrder } of planDrop(cards, index, issue.id)) {
        const card = id === issue.id ? issue : store.issues.get(id);
        if (card === undefined) continue;
        const patch = id === issue.id && stateId !== undefined ? { stateId, sortOrder } : { sortOrder };
        add(card.projectId, { kind: "issue.update", issueId: id, patch });
      }
    } else if (stateId !== undefined) {
      add(issue.projectId, { kind: "issue.update", issueId: issue.id, patch: { stateId } });
    }
    try {
      for (const ops of byProject.values()) client.mutate(ops);
    } catch (err) {
      toast.error(`The card couldn't be moved: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={collisions}
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        setDraggingId(null);
        setTarget(null);
        setHintColumn(null);
      }}
    >
      <div role="region" aria-label={label} className="flex min-h-0 flex-1 gap-4 overflow-x-auto p-4">
        {columns.map((group) => (
          <Column
            key={group.groupId}
            group={group}
            display={display}
            selection={selection}
            target={target}
            draggingId={draggingId}
            canEdit={canEdit}
            {...(onNewIssue === undefined ? {} : { onNewIssue })}
            onMove={manual && canEdit ? move : undefined}
            hint={hintColumn === group.groupId}
          />
        ))}
      </div>
      <p aria-live="polite" className="sr-only">
        {announcement}
      </p>
      <DragOverlay dropAnimation={null}>
        {draggingId !== null && <BoardCard issueId={draggingId} properties={display.properties} overlay />}
      </DragOverlay>
    </DndContext>
  );
});
