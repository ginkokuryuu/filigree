// The sidebar (UI layout spec §1): workspace switcher, primary nav, Projects, and the footer with the
// user and the sync status. Rows for screens that arrive later (Search, Inbox, My issues, Settings,
// Views) are left out until their phases.
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, ChevronsUpDown, LayoutList, LogOut, Plus, SquarePen } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, type ReactNode } from "react";
import { activeProjects, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { MemberAvatar } from "@/components/member-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { displayName, me } from "@/lib/session";
import { signOut, useWorkspace } from "@/lib/workspace-runtime";
import { cn, initialOf } from "@/lib/utils";
import { SyncStatus } from "./sync-status";

const ROW =
  "flex h-8 w-full items-center gap-2 rounded-md px-2 text-sm text-sidebar-foreground/80 outline-none transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground focus-visible:ring-2 focus-visible:ring-sidebar-ring";
const ACTIVE = "bg-sidebar-accent font-medium text-sidebar-accent-foreground";

function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="ml-auto font-sans text-xs text-muted-foreground">{children}</kbd>;
}

export const Sidebar = observer(function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { workspace, store, user } = useWorkspace();
  const createIssue = useCreateIssue();
  const navigate = useNavigate();
  const state = me();
  const workspaces = typeof state === "object" && state !== null ? state.workspaces : [workspace];
  const projects = activeProjects(store);
  const projectsHeading = useId();

  const leave = async () => {
    await signOut();
    await navigate({ to: "/sign-in" });
  };

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="p-2">
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(ROW, "h-10 font-medium text-sidebar-foreground")}>
            <span
              aria-hidden
              className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-xs font-semibold text-sidebar-primary-foreground"
            >
              {initialOf(workspace.name)}
            </span>
            <span className="min-w-0 flex-1 truncate text-left">{workspace.name}</span>
            <ChevronsUpDown aria-hidden className="size-4 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-60">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Workspaces</DropdownMenuLabel>
            {workspaces.map((w) => (
              <DropdownMenuItem key={w.id} asChild>
                <Link to="/w/$slug/issues" params={{ slug: w.slug }} onClick={onNavigate}>
                  <span className="min-w-0 flex-1 truncate">{w.name}</span>
                  {w.id === workspace.id && <Check aria-label="Current workspace" />}
                </Link>
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem asChild>
              <Link to="/">
                <Plus aria-hidden />
                Create workspace
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void leave()}>
              <LogOut aria-hidden />
              Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <nav aria-label="Workspace" className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-2 pb-4">
        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            className={ROW}
            onClick={() => {
              onNavigate?.();
              createIssue.open();
            }}
          >
            <SquarePen aria-hidden className="size-4" />
            New issue
            <Kbd>C</Kbd>
          </button>
          <Link
            to="/w/$slug/issues"
            params={{ slug: workspace.slug }}
            search={{}}
            activeOptions={{ exact: true, includeSearch: true }}
            className={ROW}
            activeProps={{ className: ACTIVE, "aria-current": "page" }}
            onClick={onNavigate}
          >
            <LayoutList aria-hidden className="size-4" />
            All issues
          </Link>
        </div>

        <section aria-labelledby={projectsHeading} className="flex flex-col gap-0.5">
          <h2 id={projectsHeading} className="px-2 pb-1 text-xs font-medium text-muted-foreground">
            Projects
          </h2>
          {projects.map((p) => (
            <Link
              key={p.id}
              to="/w/$slug/issues"
              params={{ slug: workspace.slug }}
              search={{ project: p.key }}
              activeOptions={{ exact: true, includeSearch: true }}
              className={ROW}
              activeProps={{ className: ACTIVE, "aria-current": "page" }}
              onClick={onNavigate}
            >
              <span className="w-9 shrink-0 font-mono text-xs text-muted-foreground">{p.key}</span>
              <span className="min-w-0 truncate">{p.name}</span>
            </Link>
          ))}
        </section>
      </nav>

      <div className="flex items-center gap-2 border-t border-sidebar-border px-3 py-3">
        <MemberAvatar name={displayName(user)} image={user.image} />
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate text-sm font-medium">{displayName(user)}</span>
          <SyncStatus />
        </div>
      </div>
    </div>
  );
});
