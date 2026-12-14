import type { WorkflowState } from "@filigree/domain";
import type { Actor } from "@filigree/sync";
import { CountingSql, insertEntity, logInsert } from "./apply";
import type { Migration } from "./migrate";

// Decision 0004 rule 1: where each table lives if the workspace is split into project objects.
export const TABLE_PLACEMENT: Record<string, "workspace" | "project" | "object"> = {
  projects: "workspace",
  project_members: "workspace",
  members: "workspace",
  workflow_states: "project",
  issues: "project",
  counters: "project",
  sync_log: "object",
  applied_tx: "object",
  meta: "object",
  labels: "workspace",
  issue_labels: "project",
  comments: "project",
  activity: "project",
  // Per-user rows, written by whichever object committed the edit (Task 2.4; Task 4.3 adds the path
  // from a project host). `project_id` lets the list hide a project the user can no longer see.
  notifications: "workspace",
  // In the project's host (Task 2.3). The R2 key prefix stays per workspace (`attachmentKey`), so a split
  // never copies an R2 object.
  attachments: "project",
};

// `meta` rows (`workspace_id`, `role`, `pruned_floor`) are written by init, not here, because
// project objects rerun these same migrations.
export const WORKSPACE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: (sql) => {
      sql.exec(`CREATE TABLE projects (
        id TEXT PRIMARY KEY, key TEXT UNIQUE, name TEXT, visibility TEXT,
        created_at INTEGER, archived_at INTEGER)`);
      sql.exec(`CREATE TABLE project_members (
        project_id TEXT, user_id TEXT, PRIMARY KEY (project_id, user_id))`);
      sql.exec(`CREATE TABLE members (
        user_id TEXT PRIMARY KEY, role TEXT, name TEXT, image TEXT, joined_at INTEGER)`);
      sql.exec(`CREATE TABLE workflow_states (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT, category TEXT, position REAL)`);
      sql.exec(`CREATE TABLE issues (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, number INTEGER, title TEXT, description TEXT,
        state_id TEXT, assignee_id TEXT, creator_id TEXT, created_at INTEGER, updated_at INTEGER,
        UNIQUE (project_id, number))`);
      sql.exec("CREATE INDEX issues_project_state_assignee ON issues (project_id, state_id, assignee_id)");
      sql.exec("CREATE INDEX issues_assignee_state ON issues (assignee_id, state_id)");
      sql.exec("CREATE INDEX issues_updated_at ON issues (updated_at)");
      sql.exec(`CREATE TABLE counters (
        project_id TEXT NOT NULL PRIMARY KEY, issue_counter INTEGER NOT NULL) WITHOUT ROWID`);
      sql.exec(`CREATE TABLE sync_log (
        sync_id INTEGER PRIMARY KEY, tx_id TEXT, actor TEXT, entity TEXT, entity_id TEXT,
        project_id TEXT, action TEXT, data TEXT, created_at INTEGER)`);
      sql.exec(`CREATE TABLE applied_tx (
        tx_id TEXT PRIMARY KEY, project_id TEXT, sync_id INTEGER, result TEXT, created_at INTEGER
      ) WITHOUT ROWID`);
      sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    },
  },
  {
    // Task 2.1: priorities, labels, comments, activity (shapes from decisions 0003 and 0004).
    version: 2,
    up: (sql) => {
      // 0 none, 1 urgent, 2 high, 3 medium, 4 low. Not indexed: a priority change costs no index row.
      sql.exec("ALTER TABLE issues ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
      // Workspace-wide (L1); a mirrored table after a split. Rows: the row and its `id` autoindex.
      sql.exec("CREATE TABLE labels (id TEXT PRIMARY KEY, name TEXT, color TEXT, archived_at INTEGER)");
      sql.exec(`CREATE TABLE issue_labels (
        issue_id TEXT, label_id TEXT, project_id TEXT NOT NULL, PRIMARY KEY (issue_id, label_id)) WITHOUT ROWID`);
      // `via`: the agent's client name, null for a person. Not in any key, so it costs no row.
      sql.exec(`CREATE TABLE comments (
        id TEXT PRIMARY KEY, issue_id TEXT, project_id TEXT NOT NULL, author_id TEXT, via TEXT, body TEXT,
        created_at INTEGER, updated_at INTEGER) WITHOUT ROWID`);
      // The issue page and Task 4.1's "latest 20 comments".
      sql.exec("CREATE INDEX comments_issue_created ON comments (issue_id, created_at)");
      // Clustered on (issue_id, created_at, id) instead of an `id` key plus an index: 1 row written per line, not 3.
      sql.exec(`CREATE TABLE activity (
        id TEXT, issue_id TEXT, project_id TEXT NOT NULL, actor TEXT, field TEXT, from_value TEXT, to_value TEXT,
        created_at INTEGER, PRIMARY KEY (issue_id, created_at, id)) WITHOUT ROWID`);
    },
  },
  {
    // Task 2.2: a project's swatch, a `LABEL_COLORS` key. Existing projects keep NULL (the hash pick):
    // a backfill here would not be logged, so clients would never see it. Not indexed.
    version: 3,
    up: (sql) => {
      sql.exec("ALTER TABLE projects ADD COLUMN color TEXT");
    },
  },
  {
    // Task 2.4: in-app notifications. Clustered on (user_id, created_at, id) with no other index, so a
    // row costs 1 written (decision 0003); the inbox reads one user's rows newest first from the key.
    // `actor` is the `Actor` JSON, as in `activity`; `read_at` is null until `notification.markRead`.
    version: 4,
    up: (sql) => {
      sql.exec(`CREATE TABLE notifications (
        id TEXT NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, issue_id TEXT NOT NULL, kind TEXT NOT NULL,
        actor TEXT NOT NULL, created_at INTEGER NOT NULL, read_at INTEGER,
        PRIMARY KEY (user_id, created_at, id)) WITHOUT ROWID`);
    },
  },
  {
    // Task 2.3: attachments (the plan's "schema v3", after Tasks 2.2 and 2.4 took 3 and 4). Keyed by `id`
    // without a rowid, plus an `issue_id` index for an issue's files read on the server (Task 4.1's
    // issue read, Task 4.2's purge): 2 rows written per insert. `removed_at` is not indexed, so a removal
    // writes 1. The R2 key is derived (`attachmentKey`), never stored.
    version: 5,
    up: (sql) => {
      sql.exec(`CREATE TABLE attachments (
        id TEXT PRIMARY KEY, issue_id TEXT NOT NULL, project_id TEXT NOT NULL, name TEXT NOT NULL,
        content_type TEXT NOT NULL, size INTEGER NOT NULL, uploader_id TEXT NOT NULL, created_at INTEGER NOT NULL,
        removed_at INTEGER) WITHOUT ROWID`);
      sql.exec("CREATE INDEX attachments_issue ON attachments (issue_id)");
    },
  },
  {
    // Task 2.5: the board's manual order (the plan's "schema v5", after Task 2.3 took 5). The column only:
    // no backfill, since an UPDATE of every issue in the constructor's blockConcurrencyWhile would write
    // one row per issue (5,000 in the staging `loadtest` object) and far exceed 10 ms. NULL sorts after
    // placed issues, by number. Not indexed: clients sort locally, so a placement writes the row only.
    version: 6,
    up: (sql) => {
      sql.exec("ALTER TABLE issues ADD COLUMN sort_order REAL");
    },
  },
  {
    // Review and Feedback: two `started` states between In Progress and Done in every existing project.
    // Per project, never per issue: 2 state rows and 2 `sync_log` rows each, so connected clients learn
    // the states from the log on catch-up. A name the project already has (any case) is not added again.
    // The object is skipped, not failed, when it has no owner to attribute the log rows to.
    version: 7,
    up: (sql) => {
      const db = new CountingSql(sql);
      const owner = db.first<{ user_id: string }>("SELECT user_id FROM members WHERE role = 'owner' ORDER BY user_id LIMIT 1");
      if (!owner) return;
      const actor: Actor = { userId: owner.user_id, via: null };
      const now = Date.now();
      for (const { id: projectId } of db.all<{ id: string }>("SELECT id FROM projects")) {
        const states = db.all<{ name: string | null; category: string | null; position: number | null }>(
          "SELECT name, category, position FROM workflow_states WHERE project_id = ?",
          projectId,
        );
        const positions = (category: string) =>
          states.filter((s) => s.category === category && Number.isFinite(s.position)).map((s) => s.position!);
        const completed = positions("completed");
        const started = positions("started");
        let b = completed.length > 0 ? Math.min(...completed) : undefined;
        let a: number;
        if (started.length > 0) {
          a = Math.max(...started);
        } else {
          const below = states.map((s) => s.position).filter((p): p is number => p !== null && Number.isFinite(p) && (b === undefined || p < b));
          a = below.length > 0 ? Math.max(...below) : (b ?? 1) - 1;
        }
        if (b === undefined || b <= a) b = a + 1;
        const names = new Set(states.map((s) => (s.name ?? "").toLowerCase()));
        (["Review", "Feedback"] as const).forEach((name, i) => {
          if (names.has(name.toLowerCase())) return;
          const row: WorkflowState = {
            id: crypto.randomUUID(),
            projectId,
            name,
            category: "started",
            position: a + ((i + 1) * (b - a)) / 3,
          };
          insertEntity(db, "workflow_state", row);
          logInsert(db, "migrate:7", actor, "workflow_state", row, now);
        });
      }
    },
  },
  {
    // Task 3.8: soft delete and archive. Columns only, NULL on every existing issue (no backfill, Task 2.5's
    // rule). `issues_deleted` is partial, so it holds only deleted issues: it writes no entry here (every row is
    // NULL), costs one row per delete, and makes Task 4.2's "deleted more than 30 days ago" scan a range read.
    // `archived_at` is not indexed: an archive costs the issue row, not an index entry.
    version: 8,
    up: (sql) => {
      sql.exec("ALTER TABLE issues ADD COLUMN deleted_at INTEGER");
      sql.exec("ALTER TABLE issues ADD COLUMN deleted_by TEXT");
      sql.exec("ALTER TABLE issues ADD COLUMN archived_at INTEGER");
      sql.exec("CREATE INDEX issues_deleted ON issues (deleted_at) WHERE deleted_at IS NOT NULL");
    },
  },
];
