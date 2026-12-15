// The sidebar (UI layout spec §1): workspace switcher, primary nav, the project rows (colour swatch,
// key, name) with "+" for admins and owners, and the footer with the user and the sync status. Inbox
// shows the unread count (Task 2.4); My issues opens the list of the issues assigned to the user (Task
// 2.5). Search opens the command palette and the footer's keyboard button the shortcut list (Task 2.7);
// Views (layout §1, Task 3.7) lists saved searches, the user's private ones first, then the shared ones; each opens
// All issues with its query, as saved. Trash (Task 3.8) is a quiet row at the foot of the nav.
import { Link, useNavigate } from "@tanstack/react-router";
import { can } from "@filigree/domain";
import type { SavedSearch } from "@filigree/domain";
import type { Op } from "@filigree/sync";
import {
  Bookmark,
  Check,
  ChevronsUpDown,
  CircleUserRound,
  Ellipsis,
  Inbox,
  Keyboard,
  LayoutList,
  LogOut,
  Plus,
  Search,
  Settings,
  SquarePen,
  Trash2,
  Users,
} from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, useState, type ReactNode } from "react";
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
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { undoToast } from "@/lib/undo";
import { uuidv7 } from "@/sync/sync-client";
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

/** The saved searches as Views lists them: the user's private ones first, then the shared ones, each by name. */
export function savedViews(searches: Iterable<SavedSearch>, userId: string): SavedSearch[] {
  const rank = (v: SavedSearch) => (v.ownerId === userId && !v.shared ? 0 : 1);
  return [...searches].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/**
 * Deletes the user's own view, with Undo (layout §6's toast): sent at once, and Undo saves it again under a new id
 * (a delete is hard, fix round 1 M7).
 */
function deleteOwnView(client: { mutate(ops: Op[]): unknown }, view: SavedSearch): void {
  client.mutate([{ kind: "savedSearch.delete", savedSearchId: view.id }]);
  // The only way back from a hard delete, so its window pauses on hover and focus like every Undo (final review B-I1).
  undoToast(`Deleted the view ${view.name}`, () =>
    void client.mutate([{ kind: "savedSearch.create", savedSearchId: uuidv7(), name: view.name, query: view.query, shared: view.shared }]),
  );
}

/**
 * One view: a link to All issues with its query, as saved. A shared view carries the people mark (named "Shared"
 * to assistive tech). The user's own views have a menu (share or make private, delete with Undo); an owner or admin
 * also gets one on another member's shared view (make private, delete: M2, so a removed member's views can go).
 */
const ViewRow = observer(function ViewRow({
  view,
  own,
  manages,
  rowClass,
  onNavigate,
}: {
  view: SavedSearch;
  own: boolean;
  /** The user is an owner or admin. */
  manages: boolean;
  rowClass: string;
  onNavigate?: (() => void) | undefined;
}) {
  const { workspace, client, store } = useWorkspace();
  const owner = own ? null : store.members.get(view.ownerId)?.name;
  const menu = own || (manages && view.shared);
  // Another member's shared view (an owner's or admin's delete, M2) asks first: its owner cannot get it back, and Undo
  // could only save it again as the admin's own (fix round 2).
  const [confirming, setConfirming] = useState(false);
  return (
    <div className="group/view relative flex items-center">
      <Link
        to="/w/$slug/issues"
        params={{ slug: workspace.slug }}
        search={view.query === "" ? {} : { q: view.query }}
        activeOptions={{ exact: true, includeSearch: true }}
        className={cn(rowClass, menu && "pr-8")}
        activeProps={{ className: ACTIVE, "aria-current": "page" }}
        title={owner == null ? view.query : `${view.query} (shared by ${owner})`}
        onClick={onNavigate}
      >
        {view.shared ? <Users aria-hidden className="size-4 shrink-0 text-ink-2" /> : <Bookmark aria-hidden className="size-4 shrink-0 text-ink-2" />}
        <span className="min-w-0 truncate">{view.name}</span>
        {view.shared && <span className="sr-only">, shared</span>}
      </Link>
      {menu && (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={`${view.name}: view options`}
            className="absolute right-0.5 flex size-7 items-center justify-center rounded-md text-ink-2 opacity-0 outline-none transition-opacity group-hover/view:opacity-100 hover:bg-sidebar-accent hover:text-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-sidebar-ring data-[state=open]:opacity-100 pointer-coarse:size-11 pointer-coarse:opacity-100"
          >
            <Ellipsis aria-hidden className="size-4" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-56">
            {(own || view.shared) && (
              <DropdownMenuItem onSelect={() => client.mutate([{ kind: "savedSearch.update", savedSearchId: view.id, patch: { shared: own ? !view.shared : false } }])}>
                <Users aria-hidden />
                {view.shared ? "Make private" : "Share with the workspace"}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() => (own ? deleteOwnView(client, view) : setConfirming(true))}
            >
              <Trash2 aria-hidden />
              Delete view
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      )}
      {!own && (
        <Dialog open={confirming} onOpenChange={setConfirming}>
          <DialogContent className="gap-0 p-0 sm:max-w-md">
            <div className="flex flex-col gap-2 px-5 pt-5 pb-4">
              <DialogTitle className="text-lg font-bold">Delete view</DialogTitle>
              <DialogDescription className="text-sm text-ink">
                Delete {view.name}, shared by {owner ?? "a former member"}? It leaves everyone's Views, its owner's too, and
                can't be brought back.
              </DialogDescription>
            </div>
            <DialogFooter className="items-center border-t px-5 py-3 sm:justify-end">
              <div className="flex gap-2">
                <Button variant="outline" onClick={() => setConfirming(false)}>
                  Cancel
                </Button>
                <Button
                  variant="destructive"
                  onClick={() => {
                    client.mutate([{ kind: "savedSearch.delete", savedSearchId: view.id }]);
                    setConfirming(false);
                  }}
                >
                  Delete view
                </Button>
              </div>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
});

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
  const viewsHeading = useId();
  const views = savedViews(store.savedSearches.values(), user.id);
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

        {views.length > 0 && (
          <section aria-labelledby={viewsHeading} className="flex flex-col">
            <div className="flex h-7 items-center pl-2 pointer-coarse:h-11">
              <h2 id={viewsHeading} className="caps">
                Views
              </h2>
            </div>
            {views.map((v) => (
              <ViewRow key={v.id} view={v} own={v.ownerId === user.id} manages={role === "owner" || role === "admin"} rowClass={row} onNavigate={onNavigate} />
            ))}
          </section>
        )}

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
