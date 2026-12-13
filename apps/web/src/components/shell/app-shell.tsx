// The app shell (UI layout spec §1) and the `/w/:slug` layout route that opens the workspace for it.
// Full height, no page scroll: the sidebar and the content pane scroll on their own. The sidebar is
// 240px from 768px up; below that it is a 256px drawer opened from a 48px top bar.
import { Link, Navigate, Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { Menu } from "lucide-react";
import { observer } from "mobx-react-lite";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { toast } from "sonner";
import { CreateIssueProvider, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from "@/components/ui/dialog";
import { me } from "@/lib/session";
import {
  closeWorkspace,
  endLocalSession,
  loadMe,
  useOpenWorkspace,
  WorkspaceRuntimeProvider,
  type RuntimeHandlers,
} from "@/lib/workspace-runtime";
import { Sidebar } from "./sidebar";

/** True when a key press is typing into a field (so single-key shortcuts stay off). */
function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** `C` opens the create issue dialog. */
function useShortcuts() {
  const createIssue = useCreateIssue();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || isTyping(e.target)) return;
      if (document.querySelector("[role=dialog], [role=menu]")) return;
      if (e.key === "c" || e.key === "C") {
        e.preventDefault();
        createIssue.open();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [createIssue]);
}

/** The sidebar is static from 768px up (Tailwind's `md`), a drawer below. */
const WIDE = "(min-width: 768px)";

/** Whether the viewport is at least 768px wide, kept current as it resizes. */
function useWide(): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const query = window.matchMedia(WIDE);
      query.addEventListener("change", onChange);
      return () => query.removeEventListener("change", onChange);
    },
    () => window.matchMedia(WIDE).matches,
  );
}

function Shell({ workspaceName, children }: { workspaceName: string; children: ReactNode }) {
  const [drawer, setDrawer] = useState(false);
  const wide = useWide();
  useShortcuts();
  // Exactly one Sidebar is mounted, so its landmarks, ids and sync status are never duplicated.
  return (
    <div className="flex h-dvh flex-col overflow-hidden md:flex-row">
      {wide ? (
        <aside className="w-60 shrink-0 border-r border-sidebar-border">
          <Sidebar />
        </aside>
      ) : (
        <>
          <div className="flex h-12 shrink-0 items-center gap-2 border-b px-2">
            <Button variant="ghost" size="icon" aria-label="Open navigation" onClick={() => setDrawer(true)}>
              <Menu />
            </Button>
            <span className="truncate text-sm font-medium">{workspaceName}</span>
          </div>
          <Dialog open={drawer} onOpenChange={setDrawer}>
            <DialogPortal>
              <DialogOverlay />
              <DialogPrimitive.Content
                aria-describedby={undefined}
                className="fixed inset-y-0 left-0 z-50 w-64 border-r border-sidebar-border shadow-lg outline-none data-open:animate-in data-open:slide-in-from-left data-closed:animate-out data-closed:slide-out-to-left"
              >
                <DialogTitle className="sr-only">Navigation</DialogTitle>
                <Sidebar onNavigate={() => setDrawer(false)} />
              </DialogPrimitive.Content>
            </DialogPortal>
          </Dialog>
        </>
      )}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</main>
    </div>
  );
}

/** First load only, before the local store has opened: the shell's frame, empty. */
function ShellSkeleton() {
  return (
    <div className="flex h-dvh overflow-hidden" aria-busy="true">
      <div className="hidden w-60 shrink-0 flex-col gap-3 border-r border-sidebar-border bg-sidebar p-4 md:flex">
        <div className="h-6 w-32 rounded-md bg-sidebar-accent" />
        <div className="h-4 w-24 rounded-md bg-sidebar-accent" />
        <div className="h-4 w-28 rounded-md bg-sidebar-accent" />
      </div>
      <div className="flex-1">
        <div className="h-14 border-b" />
      </div>
    </div>
  );
}

function Message({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="grid h-dvh place-items-center p-4">
      <div className="flex max-w-sm flex-col items-start gap-3">
        <h1 className="text-base font-semibold">{title}</h1>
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
        <Shell workspaceName={runtime.workspace.name}>
          <Outlet />
        </Shell>
      </CreateIssueProvider>
    </WorkspaceRuntimeProvider>
  );
});
