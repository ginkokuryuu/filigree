// One 40px list row (UI layout spec §3): key · status symbol · title · created date · assignee. The
// whole row is a link to the issue, named by its key and title. Priority and labels arrive with their
// fields (Phase 2); the row's pickers arrive with the Phase 2 list.
import { Link } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { MemberAvatar } from "@/components/member-avatar";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn, formatFullDate, formatShortDate } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";
import { StatusIcon } from "./status-icon";

/** `WEB-12`, or `WEB-?` until the server assigns the number (Review Focus 5). */
export function issueKeyLabel(issue: IssueView, projectKey: string | undefined): string {
  return issue.key ?? `${projectKey ?? "?"}-?`;
}

/** The route param of an issue: its key, or its id while the key is provisional. */
export const issueParam = (issue: IssueView) => issue.key ?? issue.id;

/**
 * The list's column grid, shared by the rows and the column header row: key (64px, from 640px),
 * status, title, created (from 768px), assignee.
 */
export const ROW_GRID =
  "grid grid-cols-[16px_minmax(0,1fr)_24px] gap-x-3 px-4 sm:grid-cols-[64px_16px_minmax(0,1fr)_24px] md:grid-cols-[64px_16px_minmax(0,1fr)_56px_24px]";

export const IssueRow = observer(function IssueRow({ issue }: { issue: IssueView }) {
  const { workspace, store } = useWorkspace();
  const project = store.projects.get(issue.projectId);
  const state = store.workflowStates.get(issue.stateId);
  const assignee = issue.assigneeId === null ? undefined : store.members.get(issue.assigneeId);
  const key = issueKeyLabel(issue, project?.key);

  return (
    <Link
      to="/w/$slug/issue/$key"
      params={{ slug: workspace.slug, key: issueParam(issue) }}
      aria-label={`${key} ${issue.title}`}
      data-issue-id={issue.id}
      className={cn(
        ROW_GRID,
        "h-row items-center border-b text-sm outline-none pointer-coarse:h-touch hover:bg-hover focus-visible:bg-selected focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
      )}
    >
      <span
        className={cn(
          "hidden truncate key-ref text-xs text-ink-2 sm:block",
          issue.key === null && "unconfirmed",
        )}
      >
        {key}
      </span>
      <span title={state?.name} className="flex">
        <StatusIcon category={state?.category} />
      </span>
      <span className="truncate">{issue.title}</span>
      <time
        dateTime={new Date(issue.createdAt).toISOString()}
        title={formatFullDate(issue.createdAt)}
        className="hidden text-right text-xs text-ink-2 tabular-nums md:block"
      >
        {formatShortDate(issue.createdAt)}
      </time>
      <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} />
    </Link>
  );
});
