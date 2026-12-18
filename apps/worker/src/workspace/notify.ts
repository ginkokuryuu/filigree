// In-app notifications (Task 2.4): who hears of an edit, the rows written for it, the unread count and
// the list. No Queue: the object that committed the transaction writes the rows itself, after the
// commit and the broadcast, in its own `transactionSync` (a notification never needs to be atomic with
// the edit, decision 0004). In Phases 2-3 that is always the workspace object, which owns `notifications`.
import { canSeeProject, mentionedUserIds, type Role } from "@filigree/domain";
import {
  NOTIFICATION_KINDS,
  NOTIFICATION_PAGE_SIZE,
  NOTIFICATION_RETENTION_DAYS,
  type Actor,
  type Notification,
  type NotificationKind,
  type NotificationPage,
} from "@filigree/sync";
import { CountingSql } from "./apply";
import { visibleProjectIds, type ProjectVisibility } from "./visibility";

/** What one op of a committed transaction did that may notify someone (`ApplyResult.notify`). */
export type NotifyEvent =
  /** An issue got a new assignee (`issue.create` with one, or an `assigneeId` that changed). */
  | { kind: "assigned"; issueId: string; projectId: string; assigneeId: string }
  /** An issue's `stateId` changed. */
  | { kind: "state_changed"; issueId: string; projectId: string }
  /** A comment was created. */
  | { kind: "commented"; issueId: string; projectId: string; commentId: string; body: string };

/** A kind's rank: when several apply to one recipient, the lowest wins (`NOTIFICATION_KINDS` order). */
const RANK = Object.fromEntries(NOTIFICATION_KINDS.map((k, i) => [k, i])) as Record<NotificationKind, number>;

type NotificationRow = {
  id: string;
  project_id: string;
  issue_id: string;
  kind: NotificationKind;
  actor: string;
  created_at: number;
  read_at: number | null;
};

/** The facts recipients are chosen from, each read by key once per write (decision 0004 rules 2 and 6). */
class Audience {
  private readonly issues = new Map<string, { assignee_id: string | null; creator_id: string } | undefined>();
  private readonly roles = new Map<string, Role | null>();
  private readonly projects = new Map<string, { visibility: "workspace" | "private" } | undefined>();

  constructor(private readonly db: CountingSql) {}

  issue(issueId: string): { assignee_id: string | null; creator_id: string } | undefined {
    if (!this.issues.has(issueId)) {
      this.issues.set(issueId, this.db.first<{ assignee_id: string | null; creator_id: string }>("SELECT assignee_id, creator_id FROM issues WHERE id = ?", issueId));
    }
    return this.issues.get(issueId);
  }

  /** The issue's commenters, except the author of `commentId` (this comment's author is the actor). */
  commenters(issueId: string, commentId: string): string[] {
    return this.db
      .all<{ author_id: string }>("SELECT DISTINCT author_id FROM comments WHERE issue_id = ? AND id <> ?", issueId, commentId)
      .map((r) => r.author_id);
  }

  /** Whether `userId` is a member who can see the project now. */
  canSee(userId: string, projectId: string): boolean {
    if (!this.roles.has(userId)) {
      this.roles.set(userId, this.db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId)?.role ?? null);
    }
    const role = this.roles.get(userId);
    if (role == null) return false;
    if (!this.projects.has(projectId)) {
      this.projects.set(projectId, this.db.first<{ visibility: "workspace" | "private" }>("SELECT visibility FROM projects WHERE id = ?", projectId));
    }
    const project = this.projects.get(projectId);
    if (project === undefined) return false;
    const inProject =
      project.visibility === "private" &&
      this.db.first("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", projectId, userId) !== undefined;
    return canSeeProject({ userId, role }, project, new Set(inProject ? [userId] : []));
  }
}

/**
 * Writes the notifications of one committed transaction, in its own `transactionSync`, and returns them
 * per recipient with the rows written. Recipients: an issue's new assignee (`assigned`); its assignee and
 * creator on a state change (`state_changed`); its assignee, creator and earlier commenters on a comment
 * (`commented`); each member a comment mentions (`mentioned`, `@[Name](userId)`). Never the actor, and only
 * members who can see the project now. One row per recipient per issue: the first kind of
 * `NOTIFICATION_KINDS` that applies. `created_at` is the transaction's `now`; `id` a new UUID.
 */
export function writeNotifications(
  storage: DurableObjectStorage,
  actor: Actor,
  events: readonly NotifyEvent[],
  now: number,
): { byUser: Map<string, Notification[]>; rowsWritten: number } {
  if (events.length === 0) return { byUser: new Map(), rowsWritten: 0 };
  return storage.transactionSync(() => {
    const db = new CountingSql(storage.sql);
    const audience = new Audience(db);
    // Per issue, in the order of its first event: each recipient's best kind.
    const issues = new Map<string, { projectId: string; best: Map<string, NotificationKind> }>();
    for (const e of events) {
      let entry = issues.get(e.issueId);
      if (entry === undefined) issues.set(e.issueId, (entry = { projectId: e.projectId, best: new Map() }));
      const best = entry.best;
      const offer = (userId: string | null | undefined, kind: NotificationKind): void => {
        if (userId == null || userId === actor.userId) return;
        const had = best.get(userId);
        if (had === undefined || RANK[kind] < RANK[had]) best.set(userId, kind);
      };
      switch (e.kind) {
        case "assigned":
          offer(e.assigneeId, "assigned");
          break;
        case "state_changed": {
          const issue = audience.issue(e.issueId);
          offer(issue?.assignee_id, "state_changed");
          offer(issue?.creator_id, "state_changed");
          break;
        }
        case "commented": {
          const issue = audience.issue(e.issueId);
          for (const userId of mentionedUserIds(e.body)) offer(userId, "mentioned");
          offer(issue?.assignee_id, "commented");
          offer(issue?.creator_id, "commented");
          for (const userId of audience.commenters(e.issueId, e.commentId)) offer(userId, "commented");
          break;
        }
      }
    }

    if (actor.via === "import") return { byUser: new Map(), rowsWritten: 0 };
    const byUser = new Map<string, Notification[]>();
    const who: Actor = { userId: actor.userId, via: actor.via };
    for (const [issueId, { projectId, best }] of issues) {
      for (const [userId, kind] of best) {
        if (!audience.canSee(userId, projectId)) continue;
        const n: Notification = { id: crypto.randomUUID(), createdAt: now, projectId, issueId, kind, actor: who, readAt: null };
        db.all(
          `INSERT INTO notifications (id, user_id, project_id, issue_id, kind, actor, created_at, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
          n.id,
          userId,
          projectId,
          issueId,
          kind,
          JSON.stringify(who),
          now,
        );
        const mine = byUser.get(userId);
        if (mine === undefined) byUser.set(userId, [n]);
        else mine.push(n);
      }
    }
    return { byUser, rowsWritten: db.rowsWritten };
  });
}

/**
 * ProjectObject side (Task 4.3, decision 0004): computes notification rows for `events` without writing to
 * `notifications` (which the workspace object owns), so the host can append them to `notify_outbox`.
 */
export function planNotifications(
  sql: SqlStorage,
  actor: Actor,
  events: readonly NotifyEvent[],
  now: number,
): { id: string; userId: string; projectId: string; issueId: string; kind: NotificationKind; actor: Actor; createdAt: number }[] {
  if (events.length === 0 || actor.via === "import") return [];
  const db = new CountingSql(sql);
  const audience = new Audience(db);
  const issues = new Map<string, { projectId: string; best: Map<string, NotificationKind> }>();
  for (const e of events) {
    let entry = issues.get(e.issueId);
    if (entry === undefined) issues.set(e.issueId, (entry = { projectId: e.projectId, best: new Map() }));
    const best = entry.best;
    const offer = (userId: string | null | undefined, kind: NotificationKind): void => {
      if (userId == null || userId === actor.userId) return;
      const had = best.get(userId);
      if (had === undefined || RANK[kind] < RANK[had]) best.set(userId, kind);
    };
    switch (e.kind) {
      case "assigned":
        offer(e.assigneeId, "assigned");
        break;
      case "state_changed": {
        const issue = audience.issue(e.issueId);
        offer(issue?.assignee_id, "state_changed");
        offer(issue?.creator_id, "state_changed");
        break;
      }
      case "commented": {
        const issue = audience.issue(e.issueId);
        for (const userId of mentionedUserIds(e.body)) offer(userId, "mentioned");
        offer(issue?.assignee_id, "commented");
        offer(issue?.creator_id, "commented");
        for (const userId of audience.commenters(e.issueId, e.commentId)) offer(userId, "commented");
        break;
      }
    }
  }
  const who: Actor = { userId: actor.userId, via: actor.via };
  const items: { id: string; userId: string; projectId: string; issueId: string; kind: NotificationKind; actor: Actor; createdAt: number }[] = [];
  for (const [issueId, { projectId, best }] of issues) {
    for (const [userId, kind] of best) {
      if (!audience.canSee(userId, projectId)) continue;
      items.push({ id: crypto.randomUUID(), userId, projectId, issueId, kind, actor: who, createdAt: now });
    }
  }
  return items;
}

/**
 * The projects whose notifications `userId` sees, as JSON for `json_each`; null for every project (an
 * owner or admin). Read per request or per event: a project the user can no longer see drops out of the
 * list and the count at once. `projects`: one `listProjects` read shared by every user of the event.
 */
export function visibleFilter(sql: SqlStorage, userId: string, role: Role, projects?: readonly ProjectVisibility[]): string | null {
  if (role === "owner" || role === "admin") return null;
  return JSON.stringify(visibleProjectIds(sql, userId, role, projects));
}

const IN_VISIBLE = "AND project_id IN (SELECT value FROM json_each(?))";

/** The oldest `created_at` that still counts (exclusive): `NOTIFICATION_RETENTION_DAYS` before `now`. */
const windowStart = (now: number): number => now - NOTIFICATION_RETENTION_DAYS * 86_400_000;

/**
 * The user's unread notifications in the projects `visible` names (`visibleFilter`), within the
 * retention window. A range of the key, so it reads at most one window of the user's rows.
 */
export function unreadCount(sql: SqlStorage, userId: string, visible: string | null, now: number): number {
  const query = `SELECT count(*) AS n FROM notifications WHERE user_id = ? AND created_at > ? AND read_at IS NULL ${visible === null ? "" : IN_VISIBLE}`;
  return sql.exec<{ n: number }>(query, userId, windowStart(now), ...(visible === null ? [] : [visible])).one().n;
}

/** A list cursor: the last row's `created_at` and `id`, as `<createdAt>:<id>`. */
const CURSOR = /^(\d{1,16}):([0-9a-f-]{36})$/;

/**
 * One page of the user's notifications, newest first, `NOTIFICATION_PAGE_SIZE` at most, within the
 * retention window and without the projects they can no longer see; read backwards along the primary
 * key, so a page reads about as many rows as it returns. `cursor`: the previous page's `nextCursor`.
 * "bad_cursor" for a malformed one.
 */
export function listNotifications(
  sql: SqlStorage,
  userId: string,
  role: Role,
  cursor: string | null,
  now: number,
): NotificationPage | "bad_cursor" {
  const after = cursor === null ? null : CURSOR.exec(cursor);
  if (after === null && cursor !== null) return "bad_cursor";
  // Once per request: the page and the unread count share it.
  const visible = visibleFilter(sql, userId, role);
  const bindings: unknown[] = [userId, windowStart(now)];
  let where = "user_id = ? AND created_at > ?";
  if (after !== null) {
    where += " AND (created_at, id) < (?, ?)";
    bindings.push(Number(after[1]), after[2]);
  }
  if (visible !== null) {
    where += ` ${IN_VISIBLE}`;
    bindings.push(visible);
  }
  const rows = sql
    .exec<NotificationRow>(
      `SELECT id, project_id, issue_id, kind, actor, created_at, read_at FROM notifications
       WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ?`,
      ...bindings,
      NOTIFICATION_PAGE_SIZE + 1,
    )
    .toArray();
  const page = rows.slice(0, NOTIFICATION_PAGE_SIZE);
  const last = page[page.length - 1];
  return {
    items: page.map(toNotification),
    nextCursor: rows.length > NOTIFICATION_PAGE_SIZE && last !== undefined ? `${last.created_at}:${last.id}` : null,
    unread: unreadCount(sql, userId, visible, now),
  };
}

function toNotification(r: NotificationRow): Notification {
  return {
    id: r.id,
    createdAt: r.created_at,
    projectId: r.project_id,
    issueId: r.issue_id,
    kind: r.kind,
    actor: JSON.parse(r.actor) as Actor,
    readAt: r.read_at,
  };
}
