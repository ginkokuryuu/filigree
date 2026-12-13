// One 40px list row (UI layout spec §3): status icon · key · title · created date · assignee. The
// whole row is a link to the issue, named by its key and title. Priority and labels arrive with their
// fields (Phase 2); the row's pickers arrive with the Phase 2 list.
import { Link } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { MemberAvatar } from "@/components/member-avatar";
import { useWorkspace } from "@/lib/workspace-runtime";
import { formatFullDate, formatShortDate } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";
import { StatusIcon } from "./status-icon";

/** `WEB-12`, or `WEB-?` until the server assigns the number (Review Focus 5). */
export function issueKeyLabel(issue: IssueView, projectKey: string | undefined): string {
  return issue.key ?? `${projectKey ?? "?"}-?`;
}

/** The route param of an issue: its key, or its id while the key is provisional. */
export const issueParam = (issue: IssueView) => issue.key ?? issue.id;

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
      className="group flex h-10 items-center gap-3 border-b px-4 text-sm outline-none hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-inset md:px-6"
    >
      <span className="hidden w-16 shrink-0 truncate font-mono text-xs text-muted-foreground tabular-nums sm:block">{key}</span>
      <span title={state?.name}>
        <StatusIcon category={state?.category} />
      </span>
      <span className="min-w-0 flex-1 truncate">{issue.title}</span>
      <time
        dateTime={new Date(issue.createdAt).toISOString()}
        title={formatFullDate(issue.createdAt)}
        className="hidden shrink-0 text-xs text-muted-foreground tabular-nums md:block"
      >
        {formatShortDate(issue.createdAt)}
      </time>
      <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} />
    </Link>
  );
});
