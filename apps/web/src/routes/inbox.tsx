// `/w/:slug/inbox`: the signed-in user's notifications (UI layout spec §7, Task 2.4), newest first, in
// 40px rows: actor avatar, issue key and title, what happened, age. Unread rows are bold. From 1024px
// opening one shows its issue in a pane on the right (`?n=<id>`); below, it opens the issue page. J and
// K move the focus, E marks the focused one read (scoped here until Task 2.7's shortcut layer). Rendered
// from memory: the first page arrived when sync went live and new rows arrive in the socket's push, so
// opening the Inbox makes no request; only scrolling to the end asks for an older page.
import type { Notification, NotificationKind } from "@filigree/sync";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowRightLeft, AtSign, MessageSquare, UserPlus, type LucideIcon } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { issueKeyLabel, issueParam } from "@/components/issues/issue-row";
import { MemberAvatar } from "@/components/member-avatar";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/lib/use-media-query";
import { useWorkspace, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { cn, formatAge, formatFullDate, formatRelative } from "@/lib/utils";
import { IssueDetail } from "@/routes/issue.$key";

export interface InboxSearch {
  /** The notification whose issue the right pane shows (from 1024px). */
  n?: string;
}

export function validateInboxSearch(search: Record<string, unknown>): InboxSearch {
  return typeof search.n === "string" && search.n !== "" ? { n: search.n } : {};
}

/** Tailwind's `lg`: the issue opens beside the list from here up. */
const SPLIT = "(min-width: 1024px)";

/** What happened, after the actor's name. */
const WHAT: Record<NotificationKind, string> = {
  assigned: "assigned you",
  mentioned: "mentioned you",
  commented: "commented",
  state_changed: "changed the status",
};

/** What happened as a line symbol, where the list is too narrow for the words. */
const WHAT_ICON: Record<NotificationKind, LucideIcon> = {
  assigned: UserPlus,
  mentioned: AtSign,
  commented: MessageSquare,
  state_changed: ArrowRightLeft,
};

/** Scrolled this close to the end, the next older page is asked for. */
const OLDER_THRESHOLD_PX = 320;

/**
 * The row grid, as the issue list's (layout §3): avatar, key (from 640px), title, what happened, age.
 * What happened is words when the list is at least 28rem wide (a container query) and a line symbol
 * below, so the key keeps its column in the narrow list beside the issue (1024-1279px).
 */
const INBOX_GRID =
  "grid grid-cols-[24px_minmax(0,1fr)_auto_2.75rem] items-center gap-x-3 px-4 sm:grid-cols-[24px_64px_minmax(0,1fr)_auto_2.75rem]";

/** The notifications the user can open: newest first, only of projects they still see. */
function inboxItems(store: WorkspaceRuntime["store"]): Notification[] {
  return [...store.notifications.values()]
    .filter((n) => store.projects.has(n.projectId))
    .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
}

/** Marks one notification read (its own workspace transaction); already read: nothing is sent. */
function markRead(client: WorkspaceRuntime["client"], n: Notification): void {
  if (n.readAt !== null) return;
  try {
    client.mutate([{ kind: "notification.markRead", createdAt: n.createdAt, id: n.id }]);
  } catch (e) {
    toast.error(`Couldn't mark it read: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Whether a key press belongs to something else: a field, an open menu or dialog, or a modified key. */
function ignoredKey(e: KeyboardEvent): boolean {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return true;
  const target = e.target instanceof HTMLElement ? e.target : null;
  if (target === null) return false;
  if (target.isContentEditable || target.closest("input, textarea, select, [role=dialog], [role=menu], [role=listbox]")) return true;
  return false;
}

const InboxRow = observer(function InboxRow({ n, selected, split }: { n: Notification; selected: boolean; split: boolean }) {
  const { workspace, store, client } = useWorkspace();
  const issue = store.issues.get(n.issueId);
  const project = store.projects.get(n.projectId);
  const actor = store.members.get(n.actor.userId);
  const actorName = actor?.name ?? "Someone";
  const unread = n.readAt === null;
  const key = issue === undefined ? undefined : issueKeyLabel(issue, project?.key);
  const title = issue?.title ?? "An issue you can't open";
  // The key first (layout §9), then who did what, when, and whether it is unread.
  const label = `${key === undefined ? "" : `${key} `}${title}, ${actorName} ${WHAT[n.kind]}, ${formatRelative(n.createdAt)}${unread ? ", unread" : ""}`;
  const Icon = WHAT_ICON[n.kind];
  const className = cn(
    INBOX_GRID,
    "h-row border-b text-sm outline-none pointer-coarse:h-touch focus-visible:bg-selected focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring",
    // The open one keeps the selected tint under the pointer too.
    selected ? "bg-selected" : "hover:bg-hover",
  );
  const body = (
    <>
      <MemberAvatar name={actorName} image={actor?.image ?? null} />
      <span className={cn("hidden truncate key-ref text-xs text-ink-2 sm:block", issue?.key === null && "unconfirmed")}>{key}</span>
      <span className={cn("truncate", unread ? "font-semibold text-ink" : "text-ink-2")}>{title}</span>
      <span title={WHAT[n.kind]} className="flex justify-end text-xs whitespace-nowrap text-ink-2">
        <Icon aria-hidden className="size-4 @md:hidden" />
        <span className="hidden @md:inline">{WHAT[n.kind]}</span>
      </span>
      <time dateTime={new Date(n.createdAt).toISOString()} title={formatFullDate(n.createdAt)} className="text-right text-xs text-ink-2 tabular-nums">
        {formatAge(n.createdAt)}
      </time>
    </>
  );
  const common = {
    "aria-label": label,
    "data-notification-id": n.id,
    className,
    onClick: () => markRead(client, n),
  };
  // From 1024px the issue opens beside the list; below, on its own page. An issue not in the store
  // (not loaded yet) opens in the pane, which says so.
  if (split || issue === undefined) {
    return (
      <Link to="/w/$slug/inbox" params={{ slug: workspace.slug }} search={{ n: n.id }} {...common}>
        {body}
      </Link>
    );
  }
  return (
    <Link to="/w/$slug/issue/$key" params={{ slug: workspace.slug, key: issueParam(issue) }} {...common}>
      {body}
    </Link>
  );
});

function SkeletonRows() {
  return (
    <div aria-hidden className="flex flex-col">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className={cn(INBOX_GRID, "h-row border-b")}>
          <div className="size-6 rounded-full bg-muted" />
          <div className="hidden h-3 w-12 rounded-sm bg-muted sm:block" />
          <div className="h-3 rounded-sm bg-muted" style={{ width: `${40 + ((i * 17) % 45)}%` }} />
          <div className="h-3 w-4 rounded-sm bg-muted @md:w-16" />
          <div className="ml-auto h-3 w-6 rounded-sm bg-muted" />
        </div>
      ))}
    </div>
  );
}

/** The right pane from 1024px: the selected notification's issue. */
const IssuePane = observer(function IssuePane({ selected }: { selected: Notification | undefined }) {
  const { store } = useWorkspace();
  const issue = selected === undefined ? undefined : store.issues.get(selected.issueId);
  // Keyed by issue: another notification's issue never inherits this one's drafts or uploads.
  if (issue !== undefined) return <IssueDetail key={issue.id} issue={issue} pane />;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="h-header shrink-0 border-b" />
      <p className="px-4 py-10 text-sm text-ink-2">
        {selected === undefined ? "Open a notification to see its issue here." : "This issue isn't in your workspace copy, or you can't see it."}
      </p>
    </div>
  );
});

export const InboxPage = observer(function InboxPage() {
  const { n: selectedId } = useSearch({ from: "/w/$slug/inbox" });
  const { workspace, store, client } = useWorkspace();
  const navigate = useNavigate();
  const split = useMediaQuery(SPLIT);
  const list = useRef<HTMLDivElement>(null);
  const items = inboxItems(store);
  const selected = selectedId === undefined ? undefined : items.find((n) => n.id === selectedId);

  // J and K move the focus along the rows, E marks the focused row read. Only while the Inbox is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((key !== "j" && key !== "k" && key !== "e") || ignoredKey(e) || list.current === null) return;
      const rows = [...list.current.querySelectorAll<HTMLElement>("[data-notification-id]")];
      const at = rows.findIndex((r) => r === document.activeElement);
      if (key === "e") {
        const id = at < 0 ? undefined : rows[at]!.dataset.notificationId;
        const n = id === undefined ? undefined : store.notifications.get(id);
        if (n === undefined) return;
        e.preventDefault();
        markRead(client, n);
        return;
      }
      e.preventDefault();
      const next = at < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, at + (key === "j" ? 1 : -1)));
      rows[next]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [store, client]);

  // Below 1024px a selection from the URL opens the issue page instead of a pane.
  useEffect(() => {
    if (split || selected === undefined) return;
    const issue = store.issues.get(selected.issueId);
    if (issue !== undefined) void navigate({ to: "/w/$slug/issue/$key", params: { slug: workspace.slug, key: issueParam(issue) }, replace: true });
  }, [split, selected, store, navigate, workspace.slug]);

  const onScroll = () => {
    const el = list.current;
    if (el === null || store.olderNotificationsCursor === null) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < OLDER_THRESHOLD_PX) void client.loadNotifications(true);
  };

  const state = client.notificationsState;
  let content;
  if (items.length > 0) {
    content = (
      <div role="list" aria-label="Notifications">
        {items.map((n) => (
          <div role="listitem" key={n.id}>
            <InboxRow n={n} selected={split && n.id === selectedId} split={split} />
          </div>
        ))}
      </div>
    );
  } else if (!store.notificationsLoaded && client.status === "offline") {
    content = <p className="px-4 py-10 text-sm text-ink-2">You're offline. Your notifications load when Filigree reconnects.</p>;
  } else if (state === "failed") {
    content = (
      <div className="flex flex-col items-start gap-4 px-4 py-10 text-sm text-ink-2">
        <span>Your notifications couldn't be loaded.</span>
        <Button variant="outline" size="sm" onClick={() => void client.loadNotifications()}>
          Try again
        </Button>
      </div>
    );
  } else if (!store.notificationsLoaded) {
    content = <SkeletonRows />;
  } else {
    content = (
      <p className="max-w-prose px-4 py-10 text-sm text-ink-2">
        Nothing here yet. When someone assigns you an issue, comments on one of yours or mentions you, it shows up here.
      </p>
    );
  }

  return (
    <div className="flex min-h-0 flex-1">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col lg:w-[26rem] lg:flex-none lg:border-r xl:w-[30rem]">
        <PageHeader title="Inbox" count={store.notificationsLoaded ? store.unreadCount : undefined} countNoun={["unread", "unread"]} showCountNoun>
          <span aria-hidden className="hidden text-xs text-ink-2 md:inline">
            <kbd className="font-sans font-semibold text-ink">J</kbd> <kbd className="font-sans font-semibold text-ink">K</kbd> move ·{" "}
            <kbd className="font-sans font-semibold text-ink">E</kbd> mark read
          </span>
        </PageHeader>
        <div ref={list} onScroll={onScroll} className="@container min-h-0 flex-1 overflow-y-auto">
          {content}
        </div>
      </div>
      {split && (
        <section aria-label="Issue" className="flex min-h-0 min-w-0 flex-1 flex-col">
          <IssuePane selected={selected} />
        </section>
      )}
    </div>
  );
});
