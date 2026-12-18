// `/w/:slug/issue/:key`: the issue page (UI layout spec §5), and the Inbox's right pane (§7). The header bar,
// then the text column (title and description edited in place, attachments, activity and the comment box),
// centred in the space left of the 288px properties panel. Rendered from the local store only; changes are
// optimistic, and a rejected one reverts with a toast (from the sync client's onReject).
import type { Issue, IssuePatch } from "@filigree/domain";
import { workspaceObjectName } from "@filigree/sync";
import { Link, useParams, useRouter } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { useEffect, useLayoutEffect, useState } from "react";
import { toast } from "sonner";
import { FileViewerProvider } from "@/components/issues/attachment-viewer";
import { AttachmentDropZone, IssueAttachments } from "@/components/issues/attachments";
import { DeferredIssueActivity } from "@/components/issues/issue-activity";
import { IssueDescription } from "@/components/issues/issue-description";
import { IssueHeader, IssueStateBanner, IssueTitle } from "@/components/issues/issue-header";
import { ReadOnlyIssue, useCanEdit } from "@/components/issues/pickers";
import { PropertiesPanel } from "@/components/issues/properties-panel";
import { registerFocusedIssue, useShortcutLayer } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { fetchIssueHistory, type LoadedHistory } from "@/lib/issue-history";
import { cn } from "@/lib/utils";
import { findIssue } from "@/lib/list-view";
import { useWorkspace, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { markNavStart } from "@/perf/nav-timing";
import type { IssueView } from "@/store/workspace-store";

/** Applies one patch to the issue as its own transaction. */
function update(client: WorkspaceRuntime["client"], issue: IssueView, patch: IssuePatch): void {
  try {
    client.mutate([{ kind: "issue.update", issueId: issue.id, patch }], { projectId: issue.projectId });
  } catch (e) {
    toast.error(`The change couldn't be made: ${e instanceof Error ? e.message : String(e)}`);
  }
}

type RemoteState =
  | { key: string; status: "loading" }
  | { key: string; status: "loaded"; data: LoadedHistory }
  | { key: string; status: "missing" };

export const IssuePage = observer(function IssuePage() {
  const { key } = useParams({ from: "/w/$slug/issue/$key" });
  const { workspace, store, user } = useWorkspace();
  // By key, or by id while its key is provisional (list-view.ts keeps the key index).
  const issue = findIssue(store, key);
  // Loaded once the store holds a snapshot of the workspace (B-M1): from IndexedDB at once on a return
  // visit, after the first snapshot on a first one. Until then a missing issue may still be on its way.
  const loaded = store.lastSyncIds[workspaceObjectName(workspace.id)] !== undefined;
  const [remote, setRemote] = useState<RemoteState | null>(null);

  // Task 4.1: an archived or old (>180d) issue is omitted from snapshots and evicted on archive. When the store
  // is loaded and does not hold `key`, fetch it on demand from `/history`.
  useEffect(() => {
    if (issue !== undefined || !loaded) return;
    const controller = new AbortController();
    setRemote({ key, status: "loading" });
    void fetchIssueHistory(workspace.id, key, { userId: user.id, signal: controller.signal, force: true })
      .then((res) => {
        if (controller.signal.aborted) return;
        setRemote(res.ok ? { key, status: "loaded", data: res.data } : { key, status: "missing" });
      })
      .catch(() => {
        if (!controller.signal.aborted) setRemote({ key, status: "missing" });
      });
    return () => controller.abort();
  }, [issue, loaded, workspace.id, key, user.id]);

  if (issue === undefined) {
    const active = remote !== null && remote.key === key ? remote : null;
    if (active?.status === "loaded") {
      const remoteIssue: IssueView = { ...active.data.issue, key: active.data.key, pending: false };
      return <IssueDetail key={remoteIssue.id} issue={remoteIssue} remoteHistory={active.data} />;
    }
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="h-header shrink-0 border-b" />
        {loaded && active?.status === "missing" && (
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

  // Keyed by issue: moving to another issue under the same route starts its drafts and uploads afresh.
  return <IssueDetail key={issue.id} issue={issue} />;
});

/**
 * An issue's header bar, text column and properties: the issue page, and the Inbox's right pane (`pane`,
 * layout spec §7). On the page the properties panel sits beside the text from 1024px of viewport (§5); in
 * the pane, from 45rem of pane (a container query: 288px of panel and at least 432px of text), so a wide
 * pane is laid out as the page is. Narrower, the properties move above the activity as a two-column grid:
 * the panel is rendered in both places and CSS shows one, so each layout keeps its own reading order.
 *
 * Its callers key it by issue id: its state (a title or description draft, a comment draft, uploads in
 * flight) belongs to one issue and must never carry over to the next one shown.
 */
export const IssueDetail = observer(function IssueDetail({
  issue,
  pane = false,
  remoteHistory,
}: {
  issue: IssueView;
  pane?: boolean;
  remoteHistory?: LoadedHistory | undefined;
}) {
  // A deleted issue opens read-only, under "In Trash · Restore" (Task 3.8): the server takes no op on it but a restore.
  const deleted = issue.deletedAt !== null;
  return (
    <ReadOnlyIssue.Provider value={deleted}>
      <IssueDetailBody issue={issue} pane={pane} remoteHistory={remoteHistory} />
    </ReadOnlyIssue.Provider>
  );
});

const IssueDetailBody = observer(function IssueDetailBody({
  issue,
  pane,
  remoteHistory,
}: {
  issue: IssueView;
  pane: boolean;
  remoteHistory?: LoadedHistory | undefined;
}) {
  const { workspace, store, client } = useWorkspace();
  const canEdit = useCanEdit();
  const deleted = issue.deletedAt !== null;
  const router = useRouter();
  const pending = store.pendingFieldsOf(issue.id);
  const save = (patch: Partial<Pick<Issue, "title" | "description">>) => update(client, issue, patch);
  // S, P, A and L (and the palette's field actions) change this issue (shortcuts.ts); keyed by issue, so this registers
  // once per issue shown. In the commit, before the page paints: a Mod+K pressed as soon as the page shows (before
  // passive effects ran) would otherwise open the palette with no issue (keyboard.spec flake, Phase 3 polish). Not a
  // deleted one: it takes no change.
  useLayoutEffect(() => (deleted ? undefined : registerFocusedIssue(issue.id)), [issue.id, deleted]);
  // Esc goes back where the page was opened from, or to the issue's project when it was opened directly.
  // In the Inbox's pane, Esc is the Inbox's (it closes the pane).
  useShortcutLayer(
    pane
      ? {}
      : {
          back: (e) => {
            markNavStart(e.timeStamp);
            if (router.history.canGoBack()) router.history.back();
            else {
              const project = store.projects.get(issue.projectId);
              void router.navigate({
                to: "/w/$slug/issues",
                params: { slug: workspace.slug },
                search: project ? { project: project.key } : {},
              });
            }
          },
        },
  );

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", pane && "@container")}>
      <IssueHeader issue={issue} />
      <IssueStateBanner issue={issue} />
      <FileViewerProvider issue={issue}>
        <div
          className={cn(
            "flex min-h-0 flex-1 flex-col overflow-y-auto",
            pane ? "@[45rem]:flex-row @[45rem]:overflow-hidden" : "lg:flex-row lg:overflow-hidden",
          )}
        >
          <AttachmentDropZone
            issue={issue}
            className={cn("min-w-0", pane ? "@[45rem]:flex-1 @[45rem]:overflow-y-auto" : "lg:flex-1 lg:overflow-y-auto")}
          >
            <article aria-label={issue.title}>
              {/* Centred in the space left of the panel (§5): 768px of text plus the 16px gutters, so the gutters only
                show when the space is narrower than the column and add no inset when it is wider. */}
              <div className="mx-auto flex max-w-[calc(var(--spacing-text)+2rem)] flex-col gap-6 px-4 pt-8 pb-16">
                <div className="flex flex-col gap-4">
                  <IssueTitle title={issue.title} pending={pending.has("title")} editable={canEdit} onSave={(title) => save({ title })} />
                  <IssueDescription
                    issue={issue}
                    description={issue.description}
                    pending={pending.has("description")}
                    editable={canEdit}
                    onSave={(description) => save({ description })}
                  />
                  <IssueAttachments issue={issue} />
                </div>
                <aside aria-label="Properties" className={cn("border-y py-5", pane ? "@[45rem]:hidden" : "lg:hidden")}>
                  <PropertiesPanel issue={issue} grid />
                </aside>
                {/* Beside the panel, a rule parts the activity from the text; stacked, the properties do. The activity
                    renders a frame after the rest of the page (DeferredIssueActivity). */}
                <div className={pane ? "@[45rem]:border-t @[45rem]:pt-6" : "lg:border-t lg:pt-6"}>
                  <DeferredIssueActivity issue={issue} remoteHistory={remoteHistory} />
                </div>
              </div>
            </article>
          </AttachmentDropZone>
          <aside
            aria-label="Properties"
            className={cn(
              "hidden shrink-0 border-l px-5 py-6",
              pane ? "@[45rem]:block @[45rem]:w-panel @[45rem]:overflow-y-auto" : "lg:block lg:w-panel lg:overflow-y-auto",
            )}
          >
            <PropertiesPanel issue={issue} />
          </aside>
        </div>
      </FileViewerProvider>
    </div>
  );
});
