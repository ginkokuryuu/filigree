// `/w/:slug/issue/:key`: the issue page (UI layout spec §5) with its title and description, edited in
// place, and the properties panel (Status, Assignee). Rendered from the local store only; changes are
// optimistic, and a rejected one reverts with a toast (from the sync client's onReject).
import { canSeeProject, type Issue, type IssuePatch } from "@filigree/domain";
import { Link, useParams } from "@tanstack/react-router";
import { ChevronRight } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { statesOf } from "@/components/issues/create-issue-dialog";
import { issueKeyLabel } from "@/components/issues/issue-row";
import { StatusIcon } from "@/components/issues/status-icon";
import { MemberAvatar } from "@/components/member-avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useWorkspace, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { projectSwatch } from "@/lib/legend";
import { cn, formatFullDate, formatRelative } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";

const UNASSIGNED = "";

/** Applies one patch to the issue as its own transaction. */
function update(client: WorkspaceRuntime["client"], issue: IssueView, patch: IssuePatch): void {
  try {
    client.mutate([{ kind: "issue.update", issueId: issue.id, patch }]);
  } catch (e) {
    toast.error(`The change couldn't be made: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The title: a button that becomes a field. Enter saves, Escape cancels, leaving the field saves. */
function TitleEditor({ title, onSave }: { title: string; onSave: (title: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const finish = (save: boolean) => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    if (save && next !== "" && next !== title) onSave(next);
  };
  return (
    <h1 className="text-xl font-bold text-balance">
      {draft === null ? (
        <button
          type="button"
          onClick={() => setDraft(title)}
          className="-mx-2 w-[calc(100%+1rem)] rounded-md px-2 py-1 text-left outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
        >
          {title}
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

/** The description: plain text until markdown (Phase 2). Ctrl/⌘ Enter saves, Escape cancels. */
function DescriptionEditor({ description, onSave }: { description: string; onSave: (d: string) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft !== null && draft !== description) onSave(draft);
    setDraft(null);
  };
  if (draft === null) {
    return (
      <button
        type="button"
        aria-label={description === "" ? "Add a description" : "Edit description"}
        onClick={() => setDraft(description)}
        className="-mx-2 min-h-16 w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left text-base leading-relaxed whitespace-pre-wrap outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        {description === "" ? <span className="text-ink-2">Add a description…</span> : description}
      </button>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label="Description"
        autoFocus
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            save();
          } else if (e.key === "Escape") {
            e.preventDefault();
            setDraft(null);
          }
        }}
        className="min-h-32 leading-relaxed md:text-base"
      />
      <div className="flex items-center justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={() => setDraft(null)}>
          Cancel
        </Button>
        <Button size="sm" onClick={save}>
          Save
        </Button>
      </div>
    </div>
  );
}

function Property({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[6rem_minmax(0,1fr)] items-center gap-2">
      <span className="text-xs text-ink-2">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

const PICKER =
  "-mx-2 h-8 w-[calc(100%+1rem)] justify-start gap-2 px-2 font-normal pointer-coarse:h-11 hover:bg-hover data-[state=open]:bg-muted";

const Properties = observer(function Properties({ issue }: { issue: IssueView }) {
  const { store, client } = useWorkspace();
  const project = store.projects.get(issue.projectId);
  const states = statesOf(store, issue.projectId);
  const state = store.workflowStates.get(issue.stateId);
  const assignee = issue.assigneeId === null ? undefined : store.members.get(issue.assigneeId);
  const creator = store.members.get(issue.creatorId);
  const projectMembers = new Set(
    [...store.projectMembers.values()].filter((pm) => pm.projectId === issue.projectId).map((pm) => pm.userId),
  );
  // Members who can see the project; the server accepts any workspace member as assignee.
  const assignable = [...store.members.values()]
    .filter((m) => project === undefined || canSeeProject(m, project, projectMembers))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <div className="grid gap-1 sm:grid-cols-2 sm:gap-x-8 lg:flex lg:flex-col">
      <Property label="Status">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className={PICKER} aria-label={`Status: ${state?.name ?? "unknown"}`}>
              <StatusIcon category={state?.category} />
              <span className="truncate">{state?.name ?? "Unknown"}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-52" align="start">
            <DropdownMenuRadioGroup value={issue.stateId} onValueChange={(stateId) => update(client, issue, { stateId })}>
              {states.map((s) => (
                <DropdownMenuRadioItem key={s.id} value={s.id}>
                  <StatusIcon category={s.category} />
                  {s.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </Property>
      <Property label="Assignee">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="sm" className={PICKER} aria-label={`Assignee: ${assignee?.name ?? "unassigned"}`}>
              <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} className="size-5" />
              <span className={assignee ? "truncate" : "truncate text-ink-2"}>{assignee?.name ?? "Unassigned"}</span>
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-60" align="end">
            <DropdownMenuRadioGroup
              value={issue.assigneeId ?? UNASSIGNED}
              onValueChange={(id) => update(client, issue, { assigneeId: id === UNASSIGNED ? null : id })}
            >
              <DropdownMenuRadioItem value={UNASSIGNED}>
                <MemberAvatar name={null} className="size-5" />
                Unassigned
              </DropdownMenuRadioItem>
              {assignable.map((m) => (
                <DropdownMenuRadioItem key={m.userId} value={m.userId}>
                  <MemberAvatar name={m.name} image={m.image} className="size-5" />
                  <span className="truncate">{m.name}</span>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </Property>
      <dl className="mt-4 flex flex-col gap-2 border-t pt-4 text-xs sm:col-span-2 lg:mt-5">
        <Meta label="Created by">{creator?.name ?? "Unknown"}</Meta>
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

function TimeAgo({ ms }: { ms: number }) {
  return (
    <time dateTime={new Date(ms).toISOString()} title={formatFullDate(ms)}>
      {formatRelative(ms)}
    </time>
  );
}

/** The issue named by the route: by key, or by id while its key is provisional. */
function findIssue(issues: ReadonlyMap<string, IssueView>, param: string): IssueView | undefined {
  const byId = issues.get(param);
  if (byId !== undefined) return byId;
  for (const issue of issues.values()) if (issue.key === param) return issue;
  return undefined;
}

export const IssuePage = observer(function IssuePage() {
  const { key } = useParams({ from: "/w/$slug/issue/$key" });
  const { workspace, store, client } = useWorkspace();
  const issue = findIssue(store.issues, key);

  if (issue === undefined) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="h-header shrink-0 border-b" />
        {client.loadProgress.done && (
          <div className="flex flex-col items-start gap-3 px-4 py-10">
            <p className="text-sm text-ink-2">There is no issue {key}, or you can't see it.</p>
            <Button variant="outline" size="sm" asChild>
              <Link to="/w/$slug/issues" params={{ slug: workspace.slug }}>
                All issues
              </Link>
            </Button>
          </div>
        )}
      </div>
    );
  }

  return <IssueDetail issue={issue} />;
});

/**
 * An issue's breadcrumb header, text column and properties: the issue page, and the Inbox's right pane
 * (`pane`, layout spec §7). On the page the properties panel sits beside the text from 1024px of
 * viewport (§5); in the pane, from 45rem of pane (a container query: 288px of panel and at least 432px
 * of text), so a wide pane is laid out as the page is and a narrow one stacks.
 */
export const IssueDetail = observer(function IssueDetail({ issue, pane = false }: { issue: IssueView; pane?: boolean }) {
  const { workspace, store, client } = useWorkspace();
  const project = store.projects.get(issue.projectId);
  const save = (patch: Partial<Pick<Issue, "title" | "description">>) => update(client, issue, patch);

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", pane && "@container")}>
      <header className="flex h-header shrink-0 items-center border-b px-4">
        <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-sm">
          {project && (
            <span
              aria-hidden
              className="mr-1 size-2.5 shrink-0 rounded-[1px]"
              style={{ background: `var(--label-${projectSwatch(project)})` }}
            />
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
      </header>
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto",
          pane ? "@[45rem]:flex-row @[45rem]:overflow-hidden" : "lg:flex-row lg:overflow-hidden",
        )}
      >
        <article className={cn("min-w-0", pane ? "@[45rem]:flex-1 @[45rem]:overflow-y-auto" : "lg:flex-1 lg:overflow-y-auto")}>
          {/* Centred in the space left of the panel (§5): 768px of text plus the 16px gutters, so the gutters only
              show when the space is narrower than the column and add no inset when it is wider. */}
          <div className="mx-auto flex max-w-[calc(var(--spacing-text)+2rem)] flex-col gap-4 px-4 py-8">
            <TitleEditor title={issue.title} onSave={(title) => save({ title })} />
            <DescriptionEditor description={issue.description} onSave={(description) => save({ description })} />
          </div>
        </article>
        <aside
          aria-label="Properties"
          className={cn(
            "shrink-0 border-t px-4 py-6",
            pane
              ? "@[45rem]:w-panel @[45rem]:overflow-y-auto @[45rem]:border-t-0 @[45rem]:border-l @[45rem]:px-5"
              : "lg:w-panel lg:overflow-y-auto lg:border-t-0 lg:border-l lg:px-5",
          )}
        >
          <Properties issue={issue} />
        </aside>
      </div>
    </div>
  );
});
