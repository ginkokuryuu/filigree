import type { WorkflowState } from "@filigree/domain";
import type { Actor } from "@filigree/sync";
import { CountingSql, insertEntity, logInsert } from "./apply";
import { FTS_BACKFILL_KEY, utcDay, type FtsBackfill } from "./fts-backfill";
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
  // Task 3.4: lives and moves with `issues`, its content table. An FTS5 table is exempt from the `project_id`
  // check (an external-content index holds no row data; every hit is joined back to `issues`), and its shadow
  // tables (`issues_fts_data`, `_idx`, `_docsize`, `_config`) are placed with it.
  issues_fts: "project",
  // Task 3.7: per-user rows like `notifications`, but synced (to their owner, or to everyone when shared).
  saved_searches: "workspace",
  // Phase 3 final review: a removed member's tombstone, kept beside `members`, which it guards (`addMember`).
  removed_members: "workspace",
  // Task 4.3 (decision 0004): pending mirror rows pushed from workspace object to project objects.
  access_outbox: "workspace",
  // Task 4.3 (decision 0004, user ruling 2026-12-13): pending notification items pushed from a project object to the workspace object.
  notify_outbox: "object",
  // Task 4.5: Jira / YouTrack / Filigree import job progress, owned by WorkspaceObject.
  import_jobs: "workspace",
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
  {
    // Task 3.4: full-text search. An external-content FTS5 index over `issues` (keyed by `issues.rowid`, so no
    // VACUUM and no INSERT OR REPLACE on `issues`), kept in step by triggers. No backfill here: the migration
    // records which rowids are not indexed yet and `ftsBackfillStep` (fts-backfill.ts) indexes them from the
    // alarm; the triggers skip those rows until then. The update trigger fires only on title and description
    // (decision 0003: any other edit would rewrite the document, +2 rows and 3-4x as many merges).
    version: 9,
    up: (sql) => {
      sql.exec(`CREATE VIRTUAL TABLE issues_fts USING fts5(
        title, description, content='issues', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`);
      for (const trigger of FTS_TRIGGERS) sql.exec(trigger);
      const upTo = sql.exec<{ n: number }>("SELECT coalesce(max(rowid), 0) AS n FROM issues").one().n;
      const state: FtsBackfill = { upTo, done: 0, day: utcDay(Date.now()), rowsToday: 0 };
      sql.exec("INSERT INTO meta (key, value) VALUES (?, ?)", FTS_BACKFILL_KEY, JSON.stringify(state));
    },
  },
  {
    // Task 3.7: saved searches. `WITHOUT ROWID` on `id` with no other index: 1 row written per insert, update or
    // delete. `shared` is 0 or 1. `sync_log.audience` says who a workspace change reaches when that is not everyone
    // (`Audience` in apply.ts): a private saved search's changes go to its owner only. A column with no default
    // writes nothing to the existing rows, which keep NULL (everyone, by `project_id` as before).
    version: 10,
    up: (sql) => {
      sql.exec(`CREATE TABLE saved_searches (
        id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, query TEXT NOT NULL, shared INTEGER NOT NULL,
        created_at INTEGER NOT NULL) WITHOUT ROWID`);
      sql.exec("ALTER TABLE sync_log ADD COLUMN audience TEXT");
    },
  },
  {
    // Phase 3 final review (A-I1): when each removed member was last removed. `member.remove` upserts the row (1 row
    // written: `WITHOUT ROWID`, no other index); `addMember` refuses an invite accept that raced the removal
    // (`REMOVED_MEMBER_HOLD_MS`) and deletes the row when the user is let back in. Not synced, never sent.
    version: 11,
    up: (sql) => {
      sql.exec("CREATE TABLE removed_members (user_id TEXT PRIMARY KEY, removed_at INTEGER NOT NULL) WITHOUT ROWID");
    },
  },
  {
    // Task 4.1 (carried from Phase 3 final review): partial index on `archived_at` so `archived=only` server search
    // is a range scan instead of a full table scan. Costs 0 rows on normal issue writes, +1 only on archive.
    version: 12,
    up: (sql) => {
      sql.exec("CREATE INDEX IF NOT EXISTS issues_archived ON issues (archived_at) WHERE archived_at IS NOT NULL");
    },
  },
  {
    // Task 4.3 (decision 0004): project-object hosting (`projects.host`, NULL = workspace object), workspace-to-host
    // mirror propagation (`access_outbox`), and host-to-workspace notification delivery (`notify_outbox`).
    version: 13,
    up: (sql) => {
      sql.exec("ALTER TABLE projects ADD COLUMN host TEXT");
      sql.exec(`CREATE TABLE access_outbox (
        host TEXT NOT NULL, seq INTEGER NOT NULL, payload TEXT NOT NULL,
        PRIMARY KEY (host, seq)) WITHOUT ROWID`);
      sql.exec("CREATE TABLE notify_outbox (seq INTEGER PRIMARY KEY, items TEXT NOT NULL)");
    },
  },
  {
    // Task 4.5: Jira / YouTrack / Filigree import job progress rows (owned by WorkspaceObject, never synced).
    version: 14,
    up: (sql) => {
      sql.exec(`CREATE TABLE import_jobs (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        project_id TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        status TEXT NOT NULL,
        total INTEGER NOT NULL,
        imported INTEGER NOT NULL,
        skipped INTEGER NOT NULL,
        errors TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);
    },
  },
];

/** A rowid the index holds or will hold through its triggers: at or below `done`, or above `upTo`. */
const indexedRowid = (ref: "new" | "old") => {
  const field = (f: "done" | "upTo") => `coalesce((SELECT json_extract(value, '$.${f}') FROM meta WHERE key = '${FTS_BACKFILL_KEY}'), 0)`;
  return `${ref}.rowid <= ${field("done")} OR ${ref}.rowid > ${field("upTo")}`;
};
const FTS_DELETE_OLD =
  "INSERT INTO issues_fts (issues_fts, rowid, title, description) VALUES ('delete', old.rowid, old.title, old.description);";
const FTS_INSERT_NEW = "INSERT INTO issues_fts (rowid, title, description) VALUES (new.rowid, new.title, new.description);";

/** The v9 triggers. Exported for the tests that put an object back to an earlier version. */
export const FTS_TRIGGERS: readonly string[] = [
  `CREATE TRIGGER issues_fts_insert AFTER INSERT ON issues WHEN ${indexedRowid("new")}
   BEGIN ${FTS_INSERT_NEW} END`,
  `CREATE TRIGGER issues_fts_delete AFTER DELETE ON issues WHEN ${indexedRowid("old")}
   BEGIN ${FTS_DELETE_OLD} END`,
  // The rowid never changes, so one guard covers both the old document's delete and the new one's insert.
  `CREATE TRIGGER issues_fts_update AFTER UPDATE OF title, description ON issues WHEN ${indexedRowid("old")}
   BEGIN ${FTS_DELETE_OLD} ${FTS_INSERT_NEW} END`,
];
