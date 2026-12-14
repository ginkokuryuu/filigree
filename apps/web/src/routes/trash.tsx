// `/w/:slug/trash` (UI layout spec §7, Task 3.8): the deleted issues of the projects the user can see, newest
// deletion first, in the list's 40px rows (status, key from 640px, title, who deleted it from 768px, when), each
// with Restore. Read from the local store: every client keeps a deleted issue (the snapshot includes it), so
// opening the Trash makes no request (Task 2.8), and a restore is an ordinary change every client applies. A row
// opens the issue's own page, read-only under "In Trash · Restore". A viewer sees the Trash but restores nothing.
import { workspaceObjectName } from "@filigree/sync";
import { RotateCcw } from "lucide-react";
import { observer } from "mobx-react-lite";
import { toast } from "sonner";
import { IssueLink, issueKeyLabel } from "@/components/issues/issue-row";
import { canEditIssues } from "@/components/issues/pickers";
import { StatusIcon } from "@/components/issues/status-icon";
import { restoreIssue } from "@/components/issues/trash-actions";
import { MemberAvatar } from "@/components/member-avatar";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { cn, formatAge, formatFullDate, formatRelative } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";

/** The row grid: status, key (from 640px), title, deleted by (from 768px), when, Restore. The list's columns and gaps. */
const TRASH_GRID =
  "grid grid-cols-[16px_minmax(0,1fr)_2.75rem_auto] items-center gap-x-3 px-4 sm:grid-cols-[16px_var(--spacing-key)_minmax(0,1fr)_2.75rem_auto] md:grid-cols-[16px_var(--spacing-key)_minmax(0,1fr)_24px_2.75rem_auto]";

const TrashRow = observer(function TrashRow({ issueId, mayRestore }: { issueId: string; mayRestore: boolean }) {
  const { workspace, store, client } = useWorkspace();
  const issue = store.issues.get(issueId);
  if (issue === undefined || issue.deletedAt === null) return null;
  const deletedAt = issue.deletedAt;
  const project = store.projects.get(issue.projectId);
  const state = store.workflowStates.get(issue.stateId);
  const key = issueKeyLabel(issue, project?.key);
  const deleter = issue.deletedBy === null ? undefined : store.members.get(issue.deletedBy);
  const deleterName = deleter?.name ?? "a former member";
  const restore = () => {
    if (restoreIssue(client, issue, key)) toast.success(`Restored ${key}`);
  };
  return (
    <div
      role="listitem"
      data-issue-id={issue.id}
      className={cn(
        TRASH_GRID,
        "group/row relative h-row border-b text-sm pointer-coarse:h-touch hover:bg-hover",
        "has-[a:focus-visible]:bg-selected has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-ring",
      )}
    >
      <StatusIcon category={state?.category} {...store.stateLook(issue.stateId)} />
      <span className="hidden truncate key-ref text-xs text-ink-2 sm:block">{key}</span>
      <IssueLink
        slug={workspace.slug}
        issue={issue}
        aria-label={`${key} ${issue.title}, deleted by ${deleterName} ${formatRelative(deletedAt)}`}
        className="min-w-0 truncate text-ink-2 outline-none after:absolute after:inset-0 after:content-['']"
      >
        {issue.title}
      </IssueLink>
      <span className="hidden md:block" title={`Deleted by ${deleterName}`}>
        <MemberAvatar name={deleter?.name ?? null} image={deleter?.image ?? null} />
      </span>
      <time dateTime={new Date(deletedAt).toISOString()} title={`Deleted ${formatFullDate(deletedAt)}`} className="text-right text-xs text-ink-2 tabular-nums">
        {formatAge(deletedAt)}
      </time>
      {mayRestore ? (
        <Button variant="ghost" size="sm" aria-label={`Restore ${key}`} className="relative z-10 -mr-2" onClick={restore}>
          <RotateCcw aria-hidden />
          Restore
        </Button>
      ) : (
        <span />
      )}
    </div>
  );
});

export const TrashPage = observer(function TrashPage() {
  const { workspace, store, user } = useWorkspace();
  const issues = store.trash;
  const firstLoad = store.lastSyncIds[workspaceObjectName(workspace.id)] === undefined;
  const mayRestore = canEditIssues(store, user.id);
  return (
    <>
      <PageHeader title="Trash" count={firstLoad ? undefined : issues.length} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {issues.length > 0 ? (
          <div role="list" aria-label="Deleted issues">
            {issues.map((issue) => (
              <TrashRow key={issue.id} issueId={issue.id} mayRestore={mayRestore} />
            ))}
          </div>
        ) : firstLoad ? null : (
          <p className="max-w-prose px-4 py-10 text-sm text-ink-2">
            The Trash is empty. An issue you delete waits here, with its comments and history, until someone restores it.
          </p>
        )}
      </div>
    </>
  );
});
