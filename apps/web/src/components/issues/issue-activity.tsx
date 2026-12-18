// The issue's activity (layout spec §5): field changes, one line each (icon, actor, change, relative time),
// interleaved by time with comments, which are cards (author, time, a menu to edit or copy a link). All of it
// comes from the local store (Task 2.1's snapshot rows and the lines the store derives); the page makes no
// request. The comment box sits at the end. An agent's change or comment names the person and the agent,
// "Ana Ruiz (via Claude Code)", with the agent badge.
import { canEditComment, type Activity, type Comment, type Label, type Priority } from "@filigree/domain";
import { SNAPSHOT_COMMENTS_PER_ISSUE, type Actor } from "@filigree/sync";
import { AlignLeft, Archive, ArchiveRestore, CirclePlus, Ellipsis, Link as LinkIcon, Pencil, RotateCcw, Tag, Trash2, Type, UserMinus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { Fragment, useContext, useEffect, useId, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { copyText } from "@/components/issues/issue-header";
import { issueParam } from "@/components/issues/issue-row";
import { LabelChip, ReadOnlyIssue, useCanEdit } from "@/components/issues/pickers";
import { PriorityIcon } from "@/components/issues/priority-icon";
import { TimeAgo } from "@/components/issues/properties-panel";
import { StatusIcon } from "@/components/issues/status-icon";
import { MemberAvatar } from "@/components/member-avatar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatActor, parseActor } from "@/lib/actor";
import { fetchIssueHistory, getCachedHistory, type LoadedHistory } from "@/lib/issue-history";
import { cn } from "@/lib/utils";
import { PRIORITY_LABELS } from "@/lib/display";
import { useWorkspace, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { useAfterFirstPaint } from "@/perf/after-first-paint";
import { uuidv7 } from "@/sync/sync-client";
import type { IssueView, WorkspaceStore } from "@/store/workspace-store";
import { CommentComposer } from "./comment-composer";
import { Markdown } from "./markdown";

type Entry =
  | { kind: "created"; at: number; id: string }
  | { kind: "line"; at: number; id: string; line: Activity }
  | { kind: "comment"; at: number; id: string; comment: Comment };

const KIND_ORDER: Record<Entry["kind"], number> = { created: 0, line: 1, comment: 2 };

const DERIVED_LINE_ID = /^\d+:/;

/** The issue's creation, its field changes and its comments, oldest first, merging local store and fetched history. */
function entriesOf(store: WorkspaceStore, issue: IssueView, history: LoadedHistory | null): Entry[] {
  const entries: Entry[] = [{ kind: "created", at: issue.createdAt, id: issue.id }];
  const commentsById = new Map<string, Comment>();
  if (history !== null) for (const c of history.comments) commentsById.set(c.id, c);
  for (const c of store.commentsOf(issue.id)) commentsById.set(c.id, c);
  for (const comment of commentsById.values()) entries.push({ kind: "comment", at: comment.createdAt, id: comment.id, comment });

  const activityById = new Map<string, Activity>();
  let newestFetchedAt = -1;
  if (history !== null) {
    for (const a of history.activity) {
      activityById.set(a.id, a);
      if (a.createdAt > newestFetchedAt) newestFetchedAt = a.createdAt;
    }
  }
  for (const a of store.activityOf(issue.id)) {
    // Avoid duplicating a derived live line (`<syncId>:<field>`) that is already covered by fetched server activity.
    if (history !== null && DERIVED_LINE_ID.test(a.id) && a.createdAt <= newestFetchedAt) continue;
    activityById.set(a.id, a);
  }
  for (const line of activityById.values()) entries.push({ kind: "line", at: line.createdAt, id: line.id, line });

  return entries.sort((a, b) => a.at - b.at || KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** An activity value: the JSON the server stored, or undefined when it is not JSON. */
function json(value: string | null): unknown {
  if (value === null) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

const ids = (value: string | null): string[] => {
  const v = json(value);
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};

const ICON = "size-4 text-ink-2";

/** What a line says after the actor, and its icon. */
function describe(store: WorkspaceStore, line: Activity): { icon: ReactNode; text: ReactNode } {
  switch (line.field) {
    case "stateId": {
      const state = store.workflowStates.get(String(json(line.toValue)));
      return {
        icon: <StatusIcon category={state?.category} {...store.stateLook(state?.id ?? "")} />,
        text: state ? (
          <>
            moved to <Value>{state.name}</Value>
          </>
        ) : (
          "changed the status"
        ),
      };
    }
    case "priority": {
      const to = json(line.toValue);
      const priority = (typeof to === "number" && to in PRIORITY_LABELS ? to : 0) as Priority;
      return {
        icon: <PriorityIcon priority={priority} />,
        text:
          priority === 0 ? (
            "removed the priority"
          ) : (
            <>
              set the priority to <Value>{PRIORITY_LABELS[priority]}</Value>
            </>
          ),
      };
    }
    case "assigneeId": {
      const to = json(line.toValue);
      const from = json(line.fromValue);
      const member = typeof to === "string" ? store.members.get(to) : undefined;
      if (typeof to === "string") {
        return {
          icon: <MemberAvatar name={member?.name ?? "?"} image={member?.image ?? null} className="size-4" />,
          text: (
            <>
              assigned <Value>{member?.name ?? "a former member"}</Value>
            </>
          ),
        };
      }
      const previous = typeof from === "string" ? store.members.get(from) : undefined;
      return {
        icon: <UserMinus aria-hidden className={ICON} />,
        text: previous ? (
          <>
            unassigned <Value>{previous.name}</Value>
          </>
        ) : (
          "removed the assignee"
        ),
      };
    }
    case "title": {
      const from = json(line.fromValue);
      const to = json(line.toValue);
      return {
        icon: <Type aria-hidden className={ICON} />,
        text:
          typeof from === "string" && typeof to === "string" ? (
            <>
              changed the title from <Value>“{from}”</Value> to <Value>“{to}”</Value>
            </>
          ) : (
            "changed the title"
          ),
      };
    }
    case "description":
      // The text is not copied into activity, so there is no diff to show.
      return { icon: <AlignLeft aria-hidden className={ICON} />, text: "changed the description" };
    case "labels": {
      const chips = (labelIds: string[]) =>
        labelIds.map((id, i) => {
          const label: Label | undefined = store.labels.get(id);
          return (
            <Fragment key={id}>
              {i > 0 && " "}
              {label ? <LabelChip label={label} className="max-w-40 align-middle" /> : <span>a removed label</span>}
            </Fragment>
          );
        });
      const added = ids(line.toValue);
      const removed = ids(line.fromValue);
      return {
        icon: <Tag aria-hidden className={ICON} />,
        text: (
          <>
            {added.length > 0 && <>added {chips(added)}</>}
            {added.length > 0 && removed.length > 0 && ", "}
            {removed.length > 0 && <>removed {chips(removed)}</>}
            {added.length === 0 && removed.length === 0 && "changed the labels"}
          </>
        ),
      };
    }
    // Task 3.8: a time in `toValue` is a delete (an archive), `null` a restore (an unarchive).
    case "deletedAt":
      return json(line.toValue) === null
        ? { icon: <RotateCcw aria-hidden className={ICON} />, text: "restored the issue from the Trash" }
        : { icon: <Trash2 aria-hidden className={ICON} />, text: "moved the issue to the Trash" };
    case "archivedAt":
      return json(line.toValue) === null
        ? { icon: <ArchiveRestore aria-hidden className={ICON} />, text: "unarchived the issue" }
        : { icon: <Archive aria-hidden className={ICON} />, text: "archived the issue" };
  }
}

/** A changed value inside a line: ink on the line's ink-2. */
function Value({ children }: { children: ReactNode }) {
  return <span className="font-semibold text-ink">{children}</span>;
}

/** An actor's name, with the agent badge when an agent acted for them. */
const ActorName = observer(function ActorName({ actor }: { actor: Actor }) {
  const { store } = useWorkspace();
  return (
    <>
      <span className="font-semibold text-ink">{formatActor(actor, store.members)}</span>
      {actor.via !== null && <span className="agent-badge ml-1.5 align-[1px]">Agent</span>}
    </>
  );
});

function Line({ icon, actor, children, at }: { icon: ReactNode; actor: Actor | null; children: ReactNode; at: number }) {
  return (
    <li className="flex items-start gap-3 py-1.5 text-sm text-ink-2">
      <span className="flex h-5 w-5 shrink-0 items-center justify-center">{icon}</span>
      <p className="min-w-0 leading-5">
        {actor ? <ActorName actor={actor} /> : <span className="font-semibold text-ink">Someone</span>} {children}{" "}
        <span aria-hidden>·</span> <TimeAgo ms={at} />
      </p>
    </li>
  );
}

const ActivityLine = observer(function ActivityLine({ line }: { line: Activity }) {
  const { store } = useWorkspace();
  const { icon, text } = describe(store, line);
  return (
    <Line icon={icon} actor={parseActor(line.actor)} at={line.createdAt}>
      {text}
    </Line>
  );
});

/**
 * Sends one transaction; a refusal (an oversized or invalid one) becomes a toast. True when sent. `onReject`
 * runs when the server refuses it for good, after the rollback, so the typed text can be given back.
 */
function send(
  client: WorkspaceRuntime["client"],
  ops: Parameters<WorkspaceRuntime["client"]["mutate"]>[0],
  onReject: () => void,
  projectId?: string,
): boolean {
  try {
    client.mutate(ops, { onReject, projectId });
    return true;
  } catch (e) {
    toast.error(`The comment couldn't be sent: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** A link to the comment: the issue's page with the comment's anchor. */
function commentLink(slug: string, issue: IssueView, commentId: string): string {
  return `${window.location.origin}/w/${slug}/issue/${encodeURIComponent(issueParam(issue))}#comment-${commentId}`;
}

const CommentCard = observer(function CommentCard({ comment, issue }: { comment: Comment; issue: IssueView }) {
  const { store, client, user, workspace } = useWorkspace();
  const [editing, setEditing] = useState(false);
  // An edit the server refused: the editor opens again with it.
  const [refused, setRefused] = useState<string | null>(null);
  const author = store.members.get(comment.authorId);
  const me = store.members.get(user.id);
  // On a deleted issue's page no comment is edited (the server takes no op on it but a restore).
  const readOnly = useContext(ReadOnlyIssue);
  const mayEdit = !readOnly && me !== undefined && canEditComment(me, comment);
  const edited = comment.updatedAt > comment.createdAt;

  return (
    <li id={`comment-${comment.id}`} className="my-2 scroll-mt-4 rounded-md border bg-field" aria-label={`Comment by ${author?.name ?? "a former member"}`}>
      <div className="flex min-h-10 items-center gap-2 py-1.5 pr-1.5 pl-3 text-sm">
        <MemberAvatar name={author?.name ?? "?"} image={author?.image ?? null} className="size-5" />
        <p className="min-w-0 leading-5">
          <ActorName actor={{ userId: comment.authorId, via: comment.via }} />{" "}
          <span className="text-ink-2">
            {/* Sent, and not yet confirmed: the `unconfirmed` underline on its time. */}
            <span aria-hidden>·</span> <TimeAgo ms={comment.createdAt} className={cn(store.commentPending(comment.id) && "unconfirmed")} />
            {edited && " · edited"}
          </span>
        </p>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-xs" aria-label="Comment actions" className="ml-auto">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            {mayEdit && (
              <DropdownMenuItem onSelect={() => setEditing(true)}>
                <Pencil />
                Edit
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => void copyText(commentLink(workspace.slug, issue, comment.id), "Link")}>
              <LinkIcon />
              Copy link
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="px-3 pb-3">
        {editing ? (
          <CommentComposer
            issue={issue}
            initial={refused ?? comment.body}
            label="Edit comment"
            submitLabel="Save"
            autoFocus
            onCancel={() => {
              setRefused(null);
              setEditing(false);
            }}
            onSubmit={(body) => {
              const reopen = () => {
                setRefused(body);
                setEditing(true);
              };
              if (body !== comment.body && !send(client, [{ kind: "comment.update", commentId: comment.id, body }], reopen, issue.projectId)) return false;
              setRefused(null);
              setEditing(false);
              return true;
            }}
          />
        ) : (
          <Markdown source={comment.body} members={store.members} />
        )}
      </div>
    </li>
  );
});

export const IssueActivity = observer(function IssueActivity({
  issue,
  remoteHistory,
}: {
  issue: IssueView;
  remoteHistory?: LoadedHistory | undefined;
}) {
  const { store, client, workspace, user } = useWorkspace();
  const canEdit = useCanEdit();
  const headingId = useId();
  const [history, setHistory] = useState<LoadedHistory | null>(
    () => remoteHistory ?? (issue.key != null && workspace?.id ? (getCachedHistory(workspace.id, issue.key) ?? null) : null),
  );
  const [loadingMore, setLoadingMore] = useState(false);

  // Sync if `remoteHistory` prop updates (e.g. archived issue loaded by IssuePage).
  useEffect(() => {
    if (remoteHistory !== undefined) setHistory(remoteHistory);
  }, [remoteHistory]);

  // Task 4.1: `activity` is omitted from snapshots and comments are capped at 20. Fetch `/history` on demand
  // (after first paint, via DeferredIssueActivity) only when the issue has edits/comments after creation, so
  // untouched issues (including all 10,000 in the `perf` seed) make zero HTTP requests.
  const needsHistory =
    remoteHistory === undefined &&
    issue.key != null &&
    Boolean(workspace?.id) &&
    (issue.updatedAt > issue.createdAt || store.commentsOf(issue.id).length >= SNAPSHOT_COMMENTS_PER_ISSUE);

  useEffect(() => {
    if (!needsHistory || issue.key == null || !workspace?.id) return;
    const controller = new AbortController();
    void fetchIssueHistory(workspace.id, issue.key, { userId: user?.id, signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted && res.ok) setHistory(res.data);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [needsHistory, workspace?.id, issue.key, user?.id]);

  const entries = entriesOf(store, issue, history);
  const hasMore = history !== null && (history.nextCommentsCursor !== null || history.nextActivityCursor !== null);

  async function loadOlder(): Promise<void> {
    if (history === null || issue.key == null || !workspace?.id || loadingMore) return;
    setLoadingMore(true);
    try {
      const res = await fetchIssueHistory(workspace.id, issue.key, {
        userId: user?.id,
        commentsCursor: history.nextCommentsCursor,
        activityCursor: history.nextActivityCursor,
      });
      if (res.ok) setHistory(res.data);
    } finally {
      setLoadingMore(false);
    }
  }

  // A copied comment link: once the comments are on the page, bring the comment into view.
  useEffect(() => {
    const hash = window.location.hash;
    if (hash.startsWith("#comment-")) document.getElementById(hash.slice(1))?.scrollIntoView({ block: "center" });
  }, []);

  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id={headingId} className="caps">
          Activity
        </h2>
        {hasMore && (
          <Button type="button" variant="ghost" size="xs" disabled={loadingMore} onClick={() => void loadOlder()}>
            {loadingMore ? "Loading older history…" : "Load older history"}
          </Button>
        )}
      </div>
      <ol className="flex flex-col">
        {entries.map((e) => {
          switch (e.kind) {
            case "created":
              return (
                <Line key="created" icon={<CirclePlus aria-hidden className={ICON} />} actor={{ userId: issue.creatorId, via: null }} at={e.at}>
                  created the issue
                </Line>
              );
            case "line":
              return <ActivityLine key={`line-${e.id}`} line={e.line} />;
            case "comment":
              return <CommentCard key={`comment-${e.id}`} comment={e.comment} issue={issue} />;
          }
        })}
      </ol>
      {canEdit ? (
        <CommentComposer
          issue={issue}
          label="Comment"
          submitLabel="Comment"
          onSubmit={(body, restore) => send(client, [{ kind: "comment.create", commentId: uuidv7(), issueId: issue.id, body }], restore, issue.projectId)}
        />
      ) : issue.deletedAt != null ? (
        <p className="text-sm text-ink-2">Restore the issue to comment on it.</p>
      ) : (
        <p className="text-sm text-ink-2">Viewers can read the comments but not add one.</p>
      )}
    </section>
  );
});

/**
 * The issue's activity one frame after the page around it (perf/after-first-paint.ts, user ruling 2026-12-15):
 * the page's first frame shows the header, title, description and properties, and the comments and the comment
 * box come in the next. Nothing about them changes but when: they render in the same place (so the tab and reading
 * order are the same), a copied comment link scrolls once they are on the page (`IssueActivity`'s own mount
 * effect), and the comment box mounts with them, so no draft or focus exists before it does. The section is the last
 * thing in its column, so it grows below what is already shown and moves nothing. Its callers are keyed by issue:
 * another issue starts again with no activity, never the previous issue's.
 */
export function DeferredIssueActivity({ issue, remoteHistory }: { issue: IssueView; remoteHistory?: LoadedHistory | undefined }) {
  return useAfterFirstPaint() ? <IssueActivity issue={issue} remoteHistory={remoteHistory} /> : null;
}
