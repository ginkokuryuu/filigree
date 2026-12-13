// A board card (UI layout spec §4): status symbol, key and assignee; the title in at most two lines; the
// priority and label chips. Hidden properties follow the Display menu. The card is a link to the issue
// (the link's box covers it); its pickers sit above that. On the field ground with a hairline and no
// shadow (DESIGN.md, the Overlays-Only Rule); the drag overlay is the one card that floats.
import { Link } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { MemberAvatar } from "@/components/member-avatar";
import { PRIORITY_LABELS, type DisplayProperty } from "@/lib/display";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { issueKeyLabel, issueParam } from "./issue-row";
import { AssigneePicker, IssueLabels, LabelPicker, PriorityPicker, StatusPicker, useCanEdit } from "./pickers";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

export const BoardCard = observer(function BoardCard({
  issueId,
  properties,
  selection,
  overlay = false,
}: {
  issueId: string;
  properties: readonly DisplayProperty[];
  selection?: Selection;
  /** The drag overlay's copy: no link, no pickers, the overlay shadow. */
  overlay?: boolean;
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

  return (
    <article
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
        {has("assignee") && (
          <AssigneePicker
            issues={[issue]}
            label={`Assignee: ${assignee?.name ?? "unassigned"}`}
            disabled={!canEdit}
            className="ml-auto size-5 rounded-full"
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
