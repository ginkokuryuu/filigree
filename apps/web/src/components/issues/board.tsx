// The board (UI layout spec §4): one 320px column per workflow state, in workflow order, 16px apart; the
// board scrolls sideways and each column scrolls (virtualized) on its own. Dragging a card to another
// column changes its state (one `issue.update`); in manual order, a drop also places it between its new
// neighbours (`sortOrder`, the midpoint; a rebalance of at most 50 neighbours when the gap runs out).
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
import type { WorkflowState } from "@filigree/domain";
import type { Op } from "@filigree/sync";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Plus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { planDrop, type IssueDisplay, type IssueGroup } from "@/lib/display";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";
import { BoardCard } from "./board-card";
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
}: {
  issueId: string;
  groupId: string;
  display: IssueDisplay;
  selection: Selection;
  disabled: boolean;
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
      <BoardCard issueId={issueId} properties={display.properties} selection={selection} />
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
}: {
  group: IssueGroup;
  display: IssueDisplay;
  selection: Selection;
  target: DropTarget | null;
  draggingId: string | null;
  canEdit: boolean;
  onNewIssue?: (group: IssueGroup) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const { setNodeRef, isOver } = useDroppable({ id: `${COLUMN_PREFIX}${group.groupId}`, data: { groupId: group.groupId } });
  const ids = group.issueIds;
  const virtualizer = useVirtualizer({
    count: ids.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => CARD_ESTIMATE_PX,
    getItemKey: (i) => ids[i]!,
    overscan: OVERSCAN,
  });
  const headingId = `board-col-${group.groupId.replace(/[^a-z0-9]+/gi, "-")}`;
  // The drop line: before the card at `index` among the others (the dragged one left out), or after the last.
  const others = draggingId === null ? ids : ids.filter((id) => id !== draggingId);
  const lineBefore = target?.groupId === group.groupId ? (others[target.index] ?? null) : undefined;
  const lineAtEnd = target?.groupId === group.groupId && lineBefore === null;

  return (
    <section
      aria-labelledby={headingId}
      data-column-id={group.groupId}
      className={cn("flex w-column shrink-0 flex-col rounded-md bg-group", isOver && "outline-1 -outline-offset-1 outline-rule")}
    >
      <header className="flex h-group shrink-0 items-center gap-2.5 pr-1.5 pl-3 pointer-coarse:h-touch">
        <StatusIcon category={group.category} className="size-[15px]" />
        <h2 id={headingId} className="flex min-w-0 items-center gap-2 text-sm font-bold">
          <span className="truncate">{group.label}</span>
          <span className="font-normal text-ink-2 tabular-nums">{ids.length}</span>
        </h2>
        {onNewIssue !== undefined && canEdit && (
          <Button variant="ghost" size="icon-sm" aria-label={`New issue in ${group.label}`} onClick={() => onNewIssue(group)} className="ml-auto text-ink-2">
            <Plus aria-hidden />
          </Button>
        )}
      </header>
      <div ref={scroller} role="list" aria-labelledby={headingId} className="min-h-0 flex-1 overflow-y-auto px-2 pb-2">
        <div ref={setNodeRef} className="relative w-full" style={{ height: Math.max(virtualizer.getTotalSize(), 48) }}>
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
                <DraggableCard issueId={id} groupId={group.groupId} display={display} selection={selection} disabled={!canEdit} />
              </div>
            );
          })}
          {lineAtEnd && (
            <div aria-hidden className="absolute right-0 left-0 h-0.5 rounded-full bg-(--drop)" style={{ top: Math.max(0, virtualizer.getTotalSize() - 5) }} />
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
    // Outside manual order a drop in its own column changes nothing: no line there.
    const shown = next !== null && (display.orderBy === "manual" || next.groupId !== columnOf.get(String(e.active.id))) ? next : null;
    setTarget((t) => (t?.groupId === shown?.groupId && t?.index === shown?.index ? t : shown));
  };
  const onDragEnd = (e: DragEndEvent) => {
    const drop = targetOf(e);
    setDraggingId(null);
    setTarget(null);
    if (drop === null) return;
    const issue = store.issues.get(String(e.active.id));
    if (issue === undefined) return;
    moveCard(issue, drop);
  };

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
    if (display.orderBy === "manual") {
      const cards = column.issueIds
        .filter((id) => id !== issue.id)
        .map((id) => store.issues.get(id))
        .filter((i): i is IssueView => i !== undefined);
      for (const { id, sortOrder } of planDrop(cards, drop.index, issue.id)) {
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
          />
        ))}
      </div>
      <DragOverlay dropAnimation={null}>
        {draggingId !== null && <BoardCard issueId={draggingId} properties={display.properties} overlay />}
      </DragOverlay>
    </DndContext>
  );
});
