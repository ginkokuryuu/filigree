// The bulk bar (UI layout spec §3): with a selection, a bar floats at the bottom of the list with the count,
// status, assignee, priority and labels, and Clear. Up to `BULK_SELECTION_MAX` issues it changes them from
// the browser, one transaction per project of at most `BULK_TX_MAX_ISSUES` issues (`applyToIssues`). Above
// that, the change belongs to the bulk-edit job (Task 4.6), not yet available. It never offers delete
// (Global Constraints: no bulk delete), although §3 lists it.
//
// While it shows, it publishes the room it takes at the bottom of the list (`bulkBarSpace`: its height, its
// 16px offset and an 8px gap), which the list and the board's columns keep free, so a row or card that J/K
// (or Tab) brings into view is never under it (WCAG 2.4.11). It wraps to two rows on a phone, so it is measured.
import { BULK_SELECTION_MAX } from "@filigree/sync";
import { ChevronDown, Tag, X } from "lucide-react";
import { observable, runInAction } from "mobx";
import { observer } from "mobx-react-lite";
import { useLayoutEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { AssigneePicker, LabelPicker, PriorityPicker, StatusPicker, useCanEdit } from "./pickers";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

const FIELD = "h-8 gap-1.5 rounded-md border bg-field px-2.5 text-sm font-semibold pointer-coarse:h-11 dark:bg-legend";

/** The bar's 16px offset from the bottom, and the gap kept above it. */
const OFFSET_PX = 16;
const GAP_PX = 8;

/** The pixels at the bottom of the list the bar covers while it shows (0 when it does not). */
export const bulkBarSpace = observable.box(0);

export const BulkBar = observer(function BulkBar({ selection }: { selection: Selection }) {
  if (selection.size === 0) return null;
  return <Bar selection={selection} />;
});

const Bar = observer(function Bar({ selection }: { selection: Selection }) {
  const { store } = useWorkspace();
  const canEdit = useCanEdit();
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = root.current;
    if (el === null) return;
    const publish = () => runInAction(() => bulkBarSpace.set(el.offsetHeight + OFFSET_PX + GAP_PX));
    publish();
    const watch = new ResizeObserver(publish);
    watch.observe(el);
    return () => {
      watch.disconnect();
      runInAction(() => bulkBarSpace.set(0));
    };
  }, []);
  const issues = selection.ids.map((id) => store.issues.get(id)).filter((i): i is IssueView => i !== undefined);
  const count = selection.size;
  const tooMany = count > BULK_SELECTION_MAX;
  const disabled = !canEdit || tooMany;

  return (
    <div ref={root} className="pointer-events-none absolute inset-x-0 bottom-4 z-30 flex justify-center px-4">
      <div
        role="toolbar"
        aria-label={`${count} selected`}
        className="pointer-events-auto flex max-w-full flex-wrap items-center gap-2 rounded-md border bg-popover p-2 pl-3 shadow-overlay"
      >
        <span className="text-sm font-semibold tabular-nums" aria-live="polite">
          {count} selected
        </span>
        <span aria-hidden className="mx-1 h-5 w-px bg-border" />
        {tooMany ? (
          <span className="flex items-center gap-2 text-sm text-ink-2">
            Changes to more than {BULK_SELECTION_MAX} issues run as a bulk edit.
            <Button variant="outline" size="sm" disabled title="Bulk edits arrive in a later release">
              Bulk edit…
            </Button>
          </span>
        ) : (
          <>
            <StatusPicker issues={issues} label="Set status" disabled={disabled} className={FIELD}>
              <StatusIcon category="unstarted" />
              Status
              <ChevronDown aria-hidden className="size-3.5 text-ink-2" />
            </StatusPicker>
            <PriorityPicker issues={issues} label="Set priority" disabled={disabled} className={FIELD}>
              <PriorityIcon priority={3} />
              Priority
              <ChevronDown aria-hidden className="size-3.5 text-ink-2" />
            </PriorityPicker>
            <AssigneePicker issues={issues} label="Set assignee" disabled={disabled} align="center" className={FIELD}>
              Assignee
              <ChevronDown aria-hidden className="size-3.5 text-ink-2" />
            </AssigneePicker>
            <LabelPicker issues={issues} label="Set labels" disabled={disabled} align="center" className={FIELD}>
              <Tag aria-hidden className="size-4 text-ink-2" />
              Labels
              <ChevronDown aria-hidden className="size-3.5 text-ink-2" />
            </LabelPicker>
          </>
        )}
        <Button variant="ghost" size="icon-sm" aria-label="Clear selection" onClick={() => selection.clear()}>
          <X aria-hidden />
        </Button>
      </div>
    </div>
  );
});
