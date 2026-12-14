// The sidebar (UI layout spec §1): workspace switcher, primary nav, the project rows (colour swatch,
// key, name) with "+" for admins and owners, and the footer with the user and the sync status. Inbox
// shows the unread count (Task 2.4); My issues opens the list of the issues assigned to the user (Task
// 2.5). Search opens the command palette and the footer's keyboard button the shortcut list (Task 2.7);
// Views arrive with saved searches (Task 3.7). Trash (Task 3.8) is a quiet row at the foot of the nav.
import { Link, useNavigate } from "@tanstack/react-router";
import { can } from "@filigree/domain";
import { Check, ChevronsUpDown, CircleUserRound, Inbox, Keyboard, LayoutList, LogOut, Plus, Search, Settings, SquarePen, Trash2 } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, type ReactNode } from "react";
import { useCommandPalette } from "@/components/command-palette";
import { activeProjects, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { focusedIssue, keysOf } from "@/components/shortcuts";
import { MemberAvatar } from "@/components/member-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { projectSwatch } from "@/lib/legend";
import { displayName, me } from "@/lib/session";
import { signOut, useWorkspace } from "@/lib/workspace-runtime";
import { cn, initialOf } from "@/lib/utils";
import { useProjectDialog } from "./project-dialog";
import { SyncStatus } from "./sync-status";

// 32px rows on a fine pointer; 44px in the drawer and on touch screens (B-M6).
const ROW =
  "group/row flex w-full items-center gap-2.5 rounded-md px-2 text-sm text-sidebar-foreground outline-none transition-colors hover:bg-sidebar-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sidebar-ring";
const ACTIVE = "bg-sidebar-accent font-semibold";

function Kbd({ children }: { children: ReactNode }) {
  // Ink on hover: ink-2 on the hover tint would fall under 4.5:1.
  return <kbd className="ml-auto font-sans text-xs text-ink-2 tabular-nums group-hover/row:text-ink">{children}</kbd>;
}

export const Sidebar = observer(function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const { workspace, store, user } = useWorkspace();
  const createIssue = useCreateIssue();
  const palette = useCommandPalette();
  const projectDialog = useProjectDialog();
  const navigate = useNavigate();
  const role = store.members.get(user.id)?.role;
  const managesProjects = role !== undefined && can(role, "project.manage");
  const state = me();
  const workspaces = typeof state === "object" && state !== null ? state.workspaces : [workspace];
  // The latest `/api/me` answer for this user (a new avatar from Settings → Profile), else the one the workspace opened with.
  const self = typeof state === "object" && state !== null && state.user.id === user.id ? state.user : user;
  const projects = activeProjects(store);
  const projectsHeading = useId();
  const unread = store.unreadCount;
  // Rendered in the drawer (phones and narrow windows): every row is a 44px target.
  const row = cn(ROW, onNavigate !== undefined ? "h-touch" : "h-nav pointer-coarse:h-touch");

  const leave = async () => {
    await signOut();
    await navigate({ to: "/sign-in" });
  };

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="px-2 pt-2 pb-1">
        <DropdownMenu>
          <DropdownMenuTrigger className={cn(ROW, "h-11 px-1.5 text-[0.9375rem] font-semibold")}>
            <span
              aria-hidden
              className="flex size-[22px] shrink-0 items-center justify-center rounded-md bg-sidebar-primary text-xs font-bold text-sidebar-primary-foreground"
            >
              {initialOf(workspace.name)}
            </span>
            <span className="min-w-0 flex-1 truncate text-left">{workspace.name}</span>
            <ChevronsUpDown aria-hidden className="size-3.5 text-ink-2" />
          </DropdownMenuTrigger>
          <DropdownMenuContent className="w-60">
            <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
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

      <nav aria-label="Workspace" className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-2 pb-4">
        <div className="flex flex-col">
          <button
            type="button"
            className={row}
            onClick={() => {
              onNavigate?.();
              palette.open({ issueId: focusedIssue() });
            }}
          >
            <Search aria-hidden className="size-4 text-ink-2" />
            Search
            <Kbd>{keysOf("palette").join(" ")}</Kbd>
          </button>
          <button
            type="button"
            className={row}
            onClick={() => {
              onNavigate?.();
              createIssue.open();
            }}
          >
            <SquarePen aria-hidden className="size-4 text-ink-2" />
            New issue
            {keysOf("create").length > 0 && <Kbd>{keysOf("create").join(" ")}</Kbd>}
          </button>
          <Link
            to="/w/$slug/inbox"
            params={{ slug: workspace.slug }}
            search={{}}
            className={row}
            activeProps={{ className: ACTIVE, "aria-current": "page" }}
            aria-label={unread > 0 ? `Inbox, ${unread} unread` : "Inbox"}
            onClick={onNavigate}
          >
            <Inbox aria-hidden className="size-4 text-ink-2" />
            Inbox
            {unread > 0 && (
              <span data-testid="inbox-unread" className="ml-auto text-xs font-bold text-ink tabular-nums">
                {unread}
              </span>
            )}
          </Link>
          <Link
            to="/w/$slug/my-issues"
            params={{ slug: workspace.slug }}
            search={{}}
            className={row}
            activeProps={{ className: ACTIVE, "aria-current": "page" }}
            onClick={onNavigate}
          >
            <CircleUserRound aria-hidden className="size-4 text-ink-2" />
            My issues
          </Link>
          <Link
            to="/w/$slug/issues"
            params={{ slug: workspace.slug }}
            search={{}}
            activeOptions={{ exact: true, includeSearch: true }}
            className={row}
            activeProps={{ className: ACTIVE, "aria-current": "page" }}
            onClick={onNavigate}
          >
            <LayoutList aria-hidden className="size-4 text-ink-2" />
            All issues
          </Link>
          <Link
            to="/w/$slug/settings"
            params={{ slug: workspace.slug }}
            className={row}
            activeProps={{ className: ACTIVE, "aria-current": "page" }}
            onClick={onNavigate}
          >
            <Settings aria-hidden className="size-4 text-ink-2" />
            Settings
          </Link>
        </div>

        <section aria-labelledby={projectsHeading} className="flex flex-col">
          <div className="flex h-7 items-center justify-between pr-0.5 pl-2 pointer-coarse:h-11">
            <h2 id={projectsHeading} className="caps">
              Projects
            </h2>
            {managesProjects && (
              <button
                type="button"
                aria-label="New project"
                title="New project"
                className="flex size-6 items-center justify-center rounded-md text-ink-2 outline-none transition-colors hover:bg-sidebar-accent hover:text-ink focus-visible:outline-2 focus-visible:outline-sidebar-ring pointer-coarse:size-11"
                onClick={() => {
                  onNavigate?.();
                  projectDialog.open();
                }}
              >
                <Plus aria-hidden className="size-4" />
              </button>
            )}
          </div>
          {projects.map((p) => (
            <Link
              key={p.id}
              to="/w/$slug/issues"
              params={{ slug: workspace.slug }}
              search={{ project: p.key }}
              activeOptions={{ exact: true, includeSearch: true }}
              className={row}
              activeProps={{ className: ACTIVE, "aria-current": "page" }}
              onClick={onNavigate}
            >
              <span
                aria-hidden
                className="mx-[3px] size-2.5 shrink-0 rounded-[1px]"
                style={{ background: `var(--label-${projectSwatch(p)})` }}
              />
              <span className="w-key-sm shrink-0 key-ref text-xs text-ink-2 group-hover/row:text-ink group-aria-[current=page]/row:text-ink">
                {p.key}
              </span>
              <span className="min-w-0 truncate">{p.name}</span>
            </Link>
          ))}
        </section>

        {/* Low emphasis, at the foot: a utility page, not a place people work in. */}
        <div className="mt-auto flex flex-col">
          <Link
            to="/w/$slug/trash"
            params={{ slug: workspace.slug }}
            className={cn(row, "text-ink-2 hover:text-ink")}
            activeProps={{ className: cn(ACTIVE, "text-ink"), "aria-current": "page" }}
            onClick={onNavigate}
          >
            <Trash2 aria-hidden className="size-4" />
            Trash
          </Link>
        </div>
      </nav>

      <div className="flex min-h-[52px] shrink-0 items-center gap-2.5 border-t border-sidebar-border mx-2 px-1 py-2">
        <MemberAvatar name={displayName(self)} image={self.image} fallbackImage={self.providerImage ?? null} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-sm leading-tight font-semibold">{displayName(self)}</span>
          <SyncStatus />
        </div>
        <button
          type="button"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          className="flex size-8 shrink-0 items-center justify-center rounded-md text-ink-2 outline-none transition-colors hover:bg-sidebar-accent hover:text-ink focus-visible:outline-2 focus-visible:outline-sidebar-ring pointer-coarse:size-11"
          onClick={() => {
            onNavigate?.();
            palette.openHelp();
          }}
        >
          <Keyboard aria-hidden className="size-4" />
        </button>
      </div>
    </div>
  );
});
