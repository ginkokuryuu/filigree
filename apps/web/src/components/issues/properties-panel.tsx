// The issue's properties (layout spec §5): Status, Priority, Assignee, Project and Labels, each a muted label
// in a fixed column and a value that opens its picker in place (the pickers of the list, Task 2.5), then the
// muted metadata. A value the server has not confirmed yet carries the `unconfirmed` underline. The project
// is shown, not changed: no op moves an issue between projects.
import { observer } from "mobx-react-lite";
import type { ReactNode } from "react";
import { AssigneePicker, IssueLabels, LabelPicker, PriorityPicker, StatusPicker, useCanEdit } from "@/components/issues/pickers";
import { PriorityIcon } from "@/components/issues/priority-icon";
import { StatusIcon } from "@/components/issues/status-icon";
import { MemberAvatar } from "@/components/member-avatar";
import { PRIORITY_LABELS } from "@/lib/display";
import { projectSwatch } from "@/lib/legend";
import { cn, formatFullDate, formatRelative } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2">
      <span className="text-xs text-ink-2">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const PICKER = "-mx-2 h-8 w-[calc(100%+1rem)] justify-start gap-2 rounded-md px-2 text-sm font-normal pointer-coarse:h-11 before:hidden";

/**
 * The panel's rows: one column in the 288px panel beside the text (`grid` false), or, where the panel
 * moves above the activity, a two-column grid from 640px (`grid`).
 */
export const PropertiesPanel = observer(function PropertiesPanel({ issue, grid = false }: { issue: IssueView; grid?: boolean }) {
  const { store } = useWorkspace();
  const canEdit = useCanEdit();
  const pending = store.pendingFieldsOf(issue.id);
  const state = store.workflowStates.get(issue.stateId);
  const assignee = issue.assigneeId === null ? undefined : store.members.get(issue.assigneeId);
  const project = store.projects.get(issue.projectId);
  const creator = store.members.get(issue.creatorId);
  const hasLabels = (store.labelIds.get(issue.id)?.size ?? 0) > 0;
  const value = (field: string, muted = false) => cn("truncate", muted && "text-ink-2", pending.has(field) && "unconfirmed");

  return (
    // `data-properties-for`: where S, P, A and L find this issue's pickers (pickers.tsx, `openPickerOn`).
    <div data-properties-for={issue.id} className={grid ? "grid gap-1 sm:grid-cols-2 sm:gap-x-8" : "flex flex-col gap-1"}>
      <Property label="Status">
        <StatusPicker issues={[issue]} label={`Status: ${state?.name ?? "unknown"}`} disabled={!canEdit} className={PICKER}>
          <StatusIcon category={state?.category} {...store.stateLook(issue.stateId)} />
          <span className={value("stateId")}>{state?.name ?? "Unknown"}</span>
        </StatusPicker>
      </Property>
      <Property label="Priority">
        <PriorityPicker issues={[issue]} label={`Priority: ${PRIORITY_LABELS[issue.priority]}`} disabled={!canEdit} className={PICKER}>
          <PriorityIcon priority={issue.priority} />
          <span className={value("priority", issue.priority === 0)}>{PRIORITY_LABELS[issue.priority]}</span>
        </PriorityPicker>
      </Property>
      <Property label="Assignee">
        <AssigneePicker issues={[issue]} label={`Assignee: ${assignee?.name ?? "unassigned"}`} disabled={!canEdit} align="start" className={PICKER}>
          <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} className="size-5" />
          <span className={value("assigneeId", assignee === undefined)}>{assignee?.name ?? "Unassigned"}</span>
        </AssigneePicker>
      </Property>
      <Property label="Project">
        <span className="flex h-8 min-w-0 items-center gap-2 text-sm pointer-coarse:h-11">
          <span
            aria-hidden
            className="size-2.5 shrink-0 rounded-[1px]"
            style={project ? { background: `var(--label-${projectSwatch(project)})` } : undefined}
          />
          {project && <span className="key-ref text-xs text-ink-2">{project.key}</span>}
          <span className="truncate">{project?.name ?? "Unknown"}</span>
        </span>
      </Property>
      <Property label="Labels">
        <LabelPicker
          issues={[issue]}
          label={hasLabels ? "Labels" : "Add labels"}
          disabled={!canEdit}
          className={cn(PICKER, "h-auto min-h-8 flex-wrap py-1")}
        >
          {hasLabels ? <IssueLabels issueId={issue.id} max={6} pendingIds={store.pendingLabelIdsOf(issue.id)} /> : <span className="text-ink-2">Add labels</span>}
        </LabelPicker>
      </Property>
      <dl className={cn("flex flex-col gap-2 border-t pt-4 text-xs", grid ? "mt-4 sm:col-span-2" : "mt-5")}>
        <Meta label="Created by">{creator?.name ?? "A former member"}</Meta>
        <Meta label="Created">
          <TimeAgo ms={issue.createdAt} />
        </Meta>
        <Meta label="Updated">
          <TimeAgo ms={issue.updatedAt} />
        </Meta>
      </dl>
    </div>
  );
});

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-2">
      <dt className="text-ink-2">{label}</dt>
      <dd className="truncate">{children}</dd>
    </div>
  );
}

/** A relative time, with the full date in its `title` and `dateTime`. */
export function TimeAgo({ ms, className }: { ms: number; className?: string }) {
  return (
    <time dateTime={new Date(ms).toISOString()} title={formatFullDate(ms)} className={className}>
      {formatRelative(ms)}
    </time>
  );
}
