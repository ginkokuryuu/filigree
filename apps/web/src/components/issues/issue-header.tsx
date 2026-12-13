// The issue page's header bar and title (layout spec §5): the breadcrumb (project, then the key), the
// overflow menu (copy link, copy key), and the title, edited in place. §5's Subscribe is left out (Task 2.4's
// recipients are fixed); archive and delete wait for the ops that do them.
import { Link } from "@tanstack/react-router";
import { ChevronRight, Ellipsis, Hash, Link as LinkIcon } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useState } from "react";
import { toast } from "sonner";
import { issueKeyLabel, issueParam } from "@/components/issues/issue-row";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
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

/** The 56px bar above the issue: breadcrumb, then the overflow menu. */
export const IssueHeader = observer(function IssueHeader({ issue }: { issue: IssueView }) {
  const { workspace, store } = useWorkspace();
  const project = store.projects.get(issue.projectId);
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
          {issueKeyLabel(issue, project?.key)}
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
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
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
