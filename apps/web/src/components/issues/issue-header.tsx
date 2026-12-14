// The issue page's header bar and title (layout spec §5): the breadcrumb (project, then the key), the
// overflow menu (copy link, copy key, archive), delete (soft, to the Trash, Task 3.8), and the title, edited in
// place. §5's Subscribe is left out (Task 2.4's recipients are fixed). Under the bar, a deleted issue shows
// "In Trash · Restore" and an archived one "Archived · Unarchive" (`IssueStateBanner`).
import { can } from "@filigree/domain";
import { Link } from "@tanstack/react-router";
import { Archive, ArchiveRestore, ChevronRight, Ellipsis, Hash, Link as LinkIcon, RotateCcw, Trash2 } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useState } from "react";
import { toast } from "sonner";
import { issueKeyLabel, issueParam } from "@/components/issues/issue-row";
import { canEditIssues, useCanEdit } from "@/components/issues/pickers";
import { TimeAgo } from "@/components/issues/properties-panel";
import { archiveIssue, deleteIssue, restoreIssue } from "@/components/issues/trash-actions";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { projectSwatch } from "@/lib/legend";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

/** Copies `text` and says so in a toast. */
export async function copyText(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied`);
  } catch {
    toast.error(`The ${what.toLowerCase()} couldn't be copied. Your browser blocked the clipboard.`);
  }
}

/** The 56px bar above the issue: breadcrumb, then the overflow menu and delete. */
export const IssueHeader = observer(function IssueHeader({ issue }: { issue: IssueView }) {
  const { workspace, store, client, user } = useWorkspace();
  // False on a deleted issue's page (`ReadOnlyIssue`): neither archive nor delete is offered there.
  const canEdit = useCanEdit();
  const role = store.members.get(user.id)?.role;
  const canDelete = canEdit && role !== undefined && can(role, "issue.delete");
  const project = store.projects.get(issue.projectId);
  const key = issueKeyLabel(issue, project?.key);
  // A provisional key (`WEB-?`) belongs to an issue the server has not created yet: nothing to archive or delete.
  const created = issue.key !== null;
  const link = () => `${window.location.origin}/w/${workspace.slug}/issue/${encodeURIComponent(issueParam(issue))}`;
  return (
    <header className="flex h-header shrink-0 items-center gap-2 border-b px-4">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-sm">
        {project && (
          <span aria-hidden className="mr-1 size-2.5 shrink-0 rounded-[1px]" style={{ background: `var(--label-${projectSwatch(project)})` }} />
        )}
        <Link
          to="/w/$slug/issues"
          params={{ slug: workspace.slug }}
          search={project ? { project: project.key } : {}}
          className="truncate rounded-sm text-ink-2 outline-none transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-ring"
        >
          {project?.name ?? "Issues"}
        </Link>
        <ChevronRight aria-hidden className="size-3.5 shrink-0 text-ink-3" />
        <span aria-current="page" className={cn("key-ref text-sm", issue.key === null && "unconfirmed")}>
          {key}
        </span>
      </nav>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label="Issue actions">
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-44">
          <DropdownMenuItem onSelect={() => void copyText(link(), "Link")}>
            <LinkIcon />
            Copy link
          </DropdownMenuItem>
          {/* A provisional key (`WEB-?`) is not a key yet. */}
          <DropdownMenuItem disabled={issue.key === null} onSelect={() => issue.key !== null && void copyText(issue.key, "Key")}>
            <Hash />
            Copy key
          </DropdownMenuItem>
          {canEdit && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem disabled={!created} onSelect={() => archiveIssue(client, issue, key, issue.archivedAt === null)}>
                {issue.archivedAt === null ? <Archive /> : <ArchiveRestore />}
                {issue.archivedAt === null ? "Archive" : "Unarchive"}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {canDelete && (
        <Button variant="ghost" size="icon-sm" aria-label="Move to Trash" title="Move to Trash" disabled={!created} onClick={() => deleteIssue(client, issue, key)}>
          <Trash2 />
        </Button>
      )}
    </header>
  );
});

/**
 * The strip under the header bar of a deleted issue ("In Trash", who deleted it and when, Restore) or an archived
 * one ("Archived", Unarchive). Restore and Unarchive need `issue.write`; a viewer reads the strip only. Nothing for
 * a live, unarchived issue.
 */
export const IssueStateBanner = observer(function IssueStateBanner({ issue }: { issue: IssueView }) {
  const { store, client, user } = useWorkspace();
  // The role, not `useCanEdit`: the deleted page is read-only, yet a member restores it from here.
  const mayChange = canEditIssues(store, user.id);
  const key = issueKeyLabel(issue, store.projects.get(issue.projectId)?.key);
  const deleted = issue.deletedAt !== null;
  if (!deleted && issue.archivedAt === null) return null;
  const deleter = issue.deletedBy === null ? undefined : store.members.get(issue.deletedBy);
  return (
    <div role="status" className="flex min-h-strip shrink-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-group px-4 py-1.5 text-sm">
      {deleted ? <Trash2 aria-hidden className="size-4 text-ink-2" /> : <Archive aria-hidden className="size-4 text-ink-2" />}
      <span className="font-semibold text-ink">{deleted ? "In Trash" : "Archived"}</span>
      {deleted && issue.deletedAt !== null && (
        <span className="text-ink-2">
          <span aria-hidden>·</span> Deleted by {deleter?.name ?? "a former member"} <TimeAgo ms={issue.deletedAt} />
        </span>
      )}
      {mayChange && (
        <Button
          variant="outline"
          size="sm"
          className="ml-auto"
          onClick={() => (deleted ? void restoreIssue(client, issue, key) : archiveIssue(client, issue, key, false))}
        >
          {deleted ? <RotateCcw aria-hidden /> : <ArchiveRestore aria-hidden />}
          {deleted ? "Restore" : "Unarchive"}
        </Button>
      )}
    </div>
  );
});

/**
 * The title: a button that becomes a field. Enter saves, Escape cancels, leaving the field saves. A title
 * the server has not confirmed yet carries the `unconfirmed` underline. For a viewer (`editable` false) it
 * is the heading alone.
 */
export function IssueTitle({ title, pending, editable, onSave }: { title: string; pending: boolean; editable: boolean; onSave: (title: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const finish = (save: boolean) => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    if (save && next !== "" && next !== title) onSave(next);
  };
  if (!editable) {
    return (
      <h1 className="text-xl font-bold text-balance">
        <span className={cn(pending && "unconfirmed")}>{title}</span>
      </h1>
    );
  }
  return (
    <h1 className="text-xl font-bold text-balance">
      {draft === null ? (
        <button
          type="button"
          onClick={() => setDraft(title)}
          className="-mx-2 w-[calc(100%+1rem)] rounded-md px-2 py-1 text-left outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className={cn(pending && "unconfirmed")}>{title}</span>
        </button>
      ) : (
        <Input
          aria-label="Title"
          autoFocus
          value={draft}
          maxLength={255}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => finish(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              finish(true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              finish(false);
            }
          }}
          className="-mx-2 h-auto w-[calc(100%+1rem)] px-2 py-1 text-xl font-bold md:text-xl"
        />
      )}
    </h1>
  );
}
