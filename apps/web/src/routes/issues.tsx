// `/w/:slug/issues`: every issue the user can see, or one project's (`?project=KEY`), newest first.
// A plain list (virtualized in Task 2.5), rendered from the local store only.
import { useSearch } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { useCreateIssue } from "@/components/issues/create-issue-dialog";
import { IssueRow } from "@/components/issues/issue-row";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/lib/workspace-runtime";

export interface IssuesSearch {
  project?: string;
}

export function validateIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  return typeof search.project === "string" && search.project !== "" ? { project: search.project } : {};
}

function SkeletonRows() {
  return (
    <div aria-hidden className="flex flex-col">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex h-10 items-center gap-3 border-b px-4 md:px-6">
          <div className="hidden h-3 w-12 rounded-sm bg-muted sm:block" />
          <div className="size-4 rounded-full bg-muted" />
          <div className="h-3 rounded-sm bg-muted" style={{ width: `${30 + ((i * 17) % 40)}%` }} />
        </div>
      ))}
    </div>
  );
}

export const IssuesPage = observer(function IssuesPage() {
  const { project: projectKey } = useSearch({ from: "/w/$slug/issues" });
  const { store, client } = useWorkspace();
  const createIssue = useCreateIssue();

  const project = projectKey === undefined ? undefined : [...store.projects.values()].find((p) => p.key === projectKey);
  const issues = [...store.issues.values()]
    .filter((i) => project === undefined || i.projectId === project.id)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  const firstLoad = !client.loadProgress.done;
  const unknownProject = projectKey !== undefined && project === undefined;

  return (
    <>
      <PageHeader
        title={project?.name ?? (unknownProject ? projectKey : "All issues")}
        projectKey={project?.key}
        count={firstLoad || unknownProject ? undefined : issues.length}
        onNewIssue={() => createIssue.open(project?.id)}
      />
      <div className="min-h-0 flex-1 overflow-y-auto">
        {unknownProject ? (
          firstLoad ? (
            <SkeletonRows />
          ) : (
            <p className="px-6 py-10 text-sm text-muted-foreground">There is no project {projectKey}, or you can't see it.</p>
          )
        ) : issues.length > 0 ? (
          <div role="list" aria-label={project ? `Issues in ${project.name}` : "All issues"}>
            {issues.map((issue) => (
              <div role="listitem" key={issue.id}>
                <IssueRow issue={issue} />
              </div>
            ))}
          </div>
        ) : firstLoad ? (
          <SkeletonRows />
        ) : (
          <div className="flex items-center gap-3 px-6 py-10 text-sm text-muted-foreground">
            <span>{project ? `No issues in ${project.name} yet` : "No issues yet"}</span>
            <Button variant="outline" size="sm" onClick={() => createIssue.open(project?.id)}>
              New issue
            </Button>
          </div>
        )}
      </div>
    </>
  );
});
