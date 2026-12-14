// The app shell (UI layout spec §1) and the `/w/:slug` layout route that opens the workspace for it.
// Full height, no page scroll: the sidebar and the content pane scroll on their own. The sidebar is
// 240px from 768px up; below that it is a 256px drawer opened from a 48px top bar.
import { Link, Navigate, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import { observer } from "mobx-react-lite";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useState, type ReactNode } from "react";
import { RemoveScrollBar } from "react-remove-scroll-bar";
import { toast } from "sonner";
import { CommandPaletteProvider, useCommandPalette } from "@/components/command-palette";
import { activeProjects, CreateIssueProvider, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { issueParam } from "@/components/issues/issue-row";
import { canEditIssues, openPickerOn } from "@/components/issues/pickers";
import { focusedIssue, setShortcutUser, useKeymap } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { QueryBarProvider } from "@/components/search-bar";
import { displayKey, EMPTY_QUERY } from "@/lib/display";
import { prepareListViews, prewarmTokens } from "@/lib/list-view";
import { navigationPending } from "@/perf/nav-timing";
import { me, meConfirmed } from "@/lib/session";
import { useMediaQuery, WIDE } from "@/lib/use-media-query";
import {
  closeWorkspace,
  endLocalSession,
  loadMe,
  useOpenWorkspace,
  useWorkspace,
  WorkspaceRuntimeProvider,
  type RuntimeHandlers,
} from "@/lib/workspace-runtime";
import { ProjectDialogProvider } from "./project-dialog";
import { Sidebar } from "./sidebar";

/**
 * The keymap's part outside any page (`shortcuts.ts`, the one keydown listener): Mod+K, C and ?, Enter's
 * navigation to the focused issue, and S/P/A/L: the field's picker on the focused issue, or the palette's
 * page for that field when no picker for it is on screen (a hidden column, a row too narrow for its labels).
 */
function useShellKeymap() {
  const { workspace, store, user } = useWorkspace();
  const createIssue = useCreateIssue();
  const palette = useCommandPalette();
  const navigate = useNavigate();
  // Whose single-key preference applies (Settings → Profile); set before any key or hint reads it.
  setShortcutUser(user.id);
  useEffect(() => {
    setShortcutUser(user.id);
    return () => setShortcutUser(null);
  }, [user.id]);
  useKeymap({
    openPalette: () => palette.open({ issueId: focusedIssue() }),
    openHelp: palette.openHelp,
    createIssue: () => createIssue.open(),
    openIssue: (issueId) => {
      const issue = store.issues.get(issueId);
      if (issue !== undefined) void navigate({ to: "/w/$slug/issue/$key", params: { slug: workspace.slug, key: issueParam(issue) } });
    },
    pick: (field, issueId) => {
      const result = openPickerOn(issueId, field);
      if (result !== "missing") return result === "opened";
      // A missing issue, or a deleted one (it takes no change, Task 3.8): nothing to pick.
      const issue = store.issues.get(issueId);
      if (!canEditIssues(store, user.id) || issue === undefined || issue.deletedAt !== null) return false;
      palette.open({ page: field, issueId });
      return true;
    },
  });
}

/**
 * The sidebar's list pages (All issues, My issues, each project), as each opens with its saved display settings and
 * no query: their views are prepared at idle time, never during a navigation, so a first visit is as quick as a
 * return (Task 2.8).
 */
function usePreparedListViews() {
  const { workspace, store, user, display } = useWorkspace();
  useEffect(
    () =>
      prepareListViews(store, () => [
        { mine: false, userId: user.id, projectId: undefined, display: display.get(displayKey(workspace.slug, "issues")), query: EMPTY_QUERY },
        { mine: true, userId: user.id, projectId: undefined, display: display.get(displayKey(workspace.slug, "my-issues")), query: EMPTY_QUERY },
        ...activeProjects(store).map((p) => ({
          mine: false,
          userId: user.id,
          projectId: p.id,
          display: display.get(displayKey(workspace.slug, "issues", p.key)),
          query: EMPTY_QUERY,
        })),
      ], navigationPending),
    [store, user.id, display, workspace.slug],
  );
  // The search tokens too (Task 3.7), so the first keystroke in the query bar never tokenizes every issue.
  useEffect(() => prewarmTokens(store, navigationPending), [store]);
}

function Shell({ workspaceName, children }: { workspaceName: string; children: ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  // The sidebar is static from 768px up (Tailwind's `md`), a drawer below.
  const wide = useMediaQuery(WIDE);
  useShellKeymap();
  usePreparedListViews();
  // The scroll lock below mounts after the shell's first commit: it measures the page's scrollbar when it
  // renders, and before that commit the page this came from (which may scroll the body) is still in place.
  const [locked, setLocked] = useState(false);
  useEffect(() => setLocked(true), []);
  // Exactly one Sidebar is mounted, so its landmarks, ids and sync status are never duplicated.
  return (
    <div className="flex h-dvh flex-col overflow-hidden md:flex-row">
      {/* The page never scrolls (the shell is the viewport's height; its panes scroll), so the body's scroll lock
          that each dialog takes (Radix, through react-remove-scroll) is held for as long as the shell is shown.
          Taken and dropped per dialog, it added and removed a stylesheet and changed an inherited property on
          <body>, which restyled the whole page: closing the palette onto a list cost about 18 ms (Task 2.8). */}
      {locked && <RemoveScrollBar />}
      {wide ? (
        <aside className="w-sidebar shrink-0 border-r border-sidebar-border">
          <Sidebar />
        </aside>
      ) : (
        <>
          <div className="flex h-topbar shrink-0 items-center gap-1 bg-sidebar px-1 text-sidebar-foreground">
            <Button variant="ghost" size="icon-touch" aria-label="Open navigation" onClick={() => setDrawer(true)}>
              <Menu />
            </Button>
            <span className="truncate text-[0.9375rem] font-semibold">{workspaceName}</span>
          </div>
          <Dialog open={drawer} onOpenChange={setDrawer}>
            <DialogPortal>
              <DialogOverlay />
              <DialogPrimitive.Content
                aria-describedby={undefined}
                className="fixed inset-y-0 left-0 z-50 w-drawer border-r border-sidebar-border shadow-overlay outline-none duration-200 ease-out data-open:animate-in data-open:slide-in-from-left data-closed:animate-out data-closed:slide-out-to-left"
              >
                <DialogTitle className="sr-only">Navigation</DialogTitle>
                <Sidebar onNavigate={() => setDrawer(false)} />
              </DialogPrimitive.Content>
            </DialogPortal>
          </Dialog>
        </>
      )}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">
        <div aria-hidden className="neat-line shrink-0" />
        {children}
      </main>
    </div>
  );
}

/** First load only, before the local store has opened: the shell's frame, empty. */
function ShellSkeleton() {
  return (
    <div className="flex h-dvh overflow-hidden" aria-busy="true">
      <div className="hidden w-sidebar shrink-0 flex-col gap-3 border-r border-sidebar-border bg-sidebar p-4 md:flex">
        <div className="h-6 w-32 rounded-md bg-sidebar-accent" />
        <div className="h-4 w-24 rounded-md bg-sidebar-accent" />
        <div className="h-4 w-28 rounded-md bg-sidebar-accent" />
      </div>
      <div className="flex-1">
        <div className="neat-line" />
        <div className="h-header border-b" />
      </div>
    </div>
  );
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid h-dvh place-items-center p-4">
      <div className="flex max-w-sm flex-col items-start gap-3">
        <h1 className="text-lg font-bold">{title}</h1>
        {children}
      </div>
    </div>
  );
}

/** `/w/:slug`: finds the workspace in `/api/me`, opens its store and sync client, renders the shell. */
export const WorkspaceLayout = observer(function WorkspaceLayout() {
  const { slug } = useParams({ from: "/w/$slug" });
  const navigate = useNavigate();
  const state = me();
  useEffect(() => void loadMe(), []);

  const session = typeof state === "object" && state !== null ? state : undefined;
  const workspace = session?.workspaces.find((w) => w.slug === slug);
  const handlers: RuntimeHandlers = {
    onSignedOut: () => {
      // No rows or outbox survive for the next user of this browser.
      void endLocalSession().then(() => navigate({ to: "/sign-in" }));
    },
    onRemoved: (w) => {
      toast(`You're no longer a member of ${w.name}`);
      void closeWorkspace();
      void loadMe(true);
      void navigate({ to: "/" });
    },
  };
  const { runtime, error } = useOpenWorkspace(workspace, session?.user, handlers);

  if (state === null) return <Navigate to="/sign-in" />;
  if (state === "error") {
    return (
      <Message title="Filigree can't reach the server">
        <p className="text-sm text-muted-foreground">Check your connection, then try again.</p>
        <Button variant="outline" onClick={() => void loadMe(true)}>
          Try again
        </Button>
      </Message>
    );
  }
  if (session !== undefined && workspace === undefined) {
    // The cached answer may simply be older than the workspace (created or joined in another browser):
    // only the server's own answer may say it is not found (B-M4). Offline, that waits for the network.
    if (!meConfirmed()) return <ShellSkeleton />;
    return (
      <Message title="Workspace not found">
        <p className="text-sm text-muted-foreground">There is no workspace at /w/{slug}, or you are not a member of it.</p>
        <Button variant="outline" asChild>
          <Link to="/">Your workspaces</Link>
        </Button>
      </Message>
    );
  }
  if (error !== null) {
    return (
      <Message title="This workspace couldn't open">
        <p className="text-sm text-muted-foreground">The browser refused its local storage. Reload the page to try again.</p>
      </Message>
    );
  }
  if (runtime === null) return <ShellSkeleton />;
  return (
    <WorkspaceRuntimeProvider runtime={runtime}>
      <CreateIssueProvider>
        <ProjectDialogProvider>
          <CommandPaletteProvider>
            {/* The one query editor (Task 3.7), made here once and kept across list navigations. */}
            <QueryBarProvider store={runtime.store}>
              <Shell workspaceName={runtime.workspace.name}>
                <Outlet />
              </Shell>
            </QueryBarProvider>
          </CommandPaletteProvider>
        </ProjectDialogProvider>
      </CreateIssueProvider>
    </WorkspaceRuntimeProvider>
  );
});
