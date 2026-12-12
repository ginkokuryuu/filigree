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
];
