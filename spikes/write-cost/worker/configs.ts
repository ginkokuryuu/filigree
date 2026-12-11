// Spike 0.8: schema configurations and transaction kinds. Plain TypeScript, imported by the Worker and by scripts/run.ts.


export type FtsKind = "none" | "ext" | "ext-of" | "contentless" | "regular";
export type IssueIndexes = "spec" | "no-updated" | "no-assignee-state" | "no-state";
export type Config = {
  name: string;
  title: string;
  /** 1 = Task 1.5 tables only; 2 = plus Task 2.1 (labels, issue_labels, priority, comments, activity) and 3.8's columns. */
  phase: 1 | 2;
  /** sync_log(sync_id INTEGER PRIMARY KEY AUTOINCREMENT) as in Task 1.5, or a plain INTEGER PRIMARY KEY. */
  autoinc: boolean;
  /** applied_tx(tx_id TEXT PRIMARY KEY ...) as a rowid table (Task 1.5) or WITHOUT ROWID. */
  appliedWithoutRowid: boolean;
  /** activity: `rowid` = id TEXT PRIMARY KEY + index (issue_id, created_at) (Task 2.1); `clustered` = WITHOUT ROWID, PRIMARY KEY (issue_id, created_at, id). */
  activity: "rowid" | "clustered";
  /** comments: `rowid` = id TEXT PRIMARY KEY, no index (Task 2.1 as written); `norowid+idx` = WITHOUT ROWID plus index (issue_id, created_at). */
  comments: "rowid" | "norowid+idx";
  /** issue_labels(issue_id, label_id, PRIMARY KEY(issue_id, label_id)) as a rowid table or WITHOUT ROWID. */
  issueLabels: "rowid" | "norowid";
  /** ext = content='issues' with an unrestricted AFTER UPDATE trigger (Task 3.4 as written); ext-of = the same with AFTER UPDATE OF title, description. */
  fts: FtsKind;
  ftsOptions: string[];
  issueIndexes: IssueIndexes;
};

const P1_SPEC: Config = {
  name: "spec-p1",
  title: "Task 1.5 schema as written (Phase 1, no FTS)",
  phase: 1,
  autoinc: true,
  appliedWithoutRowid: false,
  activity: "rowid",
  comments: "rowid",
  issueLabels: "rowid",
  fts: "none",
  ftsOptions: [],
  issueIndexes: "spec",
};
const P2_SPEC: Config = {
  ...P1_SPEC,
  name: "spec-p2fts",
  title: "Tasks 1.5 + 2.1 + 3.4 as written (FTS external content, unrestricted update trigger)",
  phase: 2,
  fts: "ext",
};
const P1_PROP: Config = {
  ...P1_SPEC,
  name: "prop-p1",
  title: "Proposed, Phase 1: sync_log without AUTOINCREMENT, applied_tx WITHOUT ROWID",
  autoinc: false,
  appliedWithoutRowid: true,
};
const P2_PROP_NOFTS: Config = {
  ...P1_PROP,
  name: "prop-p2",
  title: "Proposed, Phase 2 before 3.4: + activity clustered, comments WITHOUT ROWID + index, issue_labels WITHOUT ROWID",
  phase: 2,
  activity: "clustered",
  comments: "norowid+idx",
  issueLabels: "norowid",
};
const P2_PROP: Config = {
  ...P2_PROP_NOFTS,
  name: "prop-p2fts",
  title: "Proposed, Phase 2 + 3.4: FTS external content, AFTER UPDATE OF title, description",
  fts: "ext-of",
};

export const CONFIGS: Config[] = [
  P1_SPEC,
  P1_PROP,
  P2_SPEC,
  P2_PROP_NOFTS,
  P2_PROP,
  // FTS5 variants, on the proposed Phase 2 base.
  { ...P2_PROP, name: "fts-ext", title: "FTS external content, unrestricted update trigger", fts: "ext" },
  { ...P2_PROP, name: "fts-contentless", title: "FTS contentless (content='', contentless_delete=1)", fts: "contentless" },
  { ...P2_PROP, name: "fts-regular", title: "FTS regular table (own _content copy)", fts: "regular" },
  { ...P2_PROP, name: "fts-ext-of-col", title: "ext-of, detail=column", ftsOptions: ["detail=column"] },
  { ...P2_PROP, name: "fts-ext-of-none", title: "ext-of, detail=none", ftsOptions: ["detail=none"] },
  { ...P2_PROP, name: "fts-ext-of-nosize", title: "ext-of, columnsize=0", ftsOptions: ["columnsize=0"] },
  // Index variants, on the proposed Phase 2 + FTS base.
  { ...P2_PROP, name: "idx-no-updated", title: "drop issues(updated_at)", issueIndexes: "no-updated" },
  { ...P2_PROP, name: "idx-no-assignee-state", title: "drop issues(assignee_id, state_id)", issueIndexes: "no-assignee-state" },
  {
    ...P2_PROP,
    name: "idx-no-state",
    title: "state_id out of both indexes: issues(project_id, assignee_id), issues(assignee_id)",
    issueIndexes: "no-state",
  },
];

export const TOKENIZE = "tokenize='unicode61 remove_diacritics 2'";

export function schemaSql(c: Config): string[] {
  const s: string[] = [];
  s.push(
    `CREATE TABLE projects(id TEXT PRIMARY KEY, key TEXT UNIQUE, name TEXT, visibility TEXT,
       issue_counter INTEGER NOT NULL DEFAULT 0, created_at INTEGER, archived_at INTEGER)`,
    `CREATE TABLE project_members(project_id TEXT, user_id TEXT, PRIMARY KEY(project_id, user_id))`,
    `CREATE TABLE members(user_id TEXT PRIMARY KEY, role TEXT, name TEXT, image TEXT, joined_at INTEGER)`,
    `CREATE TABLE workflow_states(id TEXT PRIMARY KEY, project_id TEXT, name TEXT, category TEXT, position REAL)`,
  );
  const p2cols = c.phase === 2 ? `, priority INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, deleted_by TEXT` : "";
  s.push(
    `CREATE TABLE issues(id TEXT PRIMARY KEY, project_id TEXT, number INTEGER, title TEXT, description TEXT,
       state_id TEXT, assignee_id TEXT, creator_id TEXT, created_at INTEGER, updated_at INTEGER${p2cols},
       UNIQUE(project_id, number))`,
  );
  switch (c.issueIndexes) {
    case "spec":
      s.push(`CREATE INDEX issues_psa ON issues(project_id, state_id, assignee_id)`);
      s.push(`CREATE INDEX issues_as ON issues(assignee_id, state_id)`);
      s.push(`CREATE INDEX issues_updated ON issues(updated_at)`);
      break;
    case "no-updated":
      s.push(`CREATE INDEX issues_psa ON issues(project_id, state_id, assignee_id)`);
      s.push(`CREATE INDEX issues_as ON issues(assignee_id, state_id)`);
      break;
    case "no-assignee-state":
      s.push(`CREATE INDEX issues_psa ON issues(project_id, state_id, assignee_id)`);
      s.push(`CREATE INDEX issues_updated ON issues(updated_at)`);
      break;
    case "no-state":
      s.push(`CREATE INDEX issues_pa ON issues(project_id, assignee_id)`);
      s.push(`CREATE INDEX issues_a ON issues(assignee_id)`);
      s.push(`CREATE INDEX issues_updated ON issues(updated_at)`);
      break;
  }
  s.push(
    `CREATE TABLE sync_log(sync_id INTEGER PRIMARY KEY${c.autoinc ? " AUTOINCREMENT" : ""}, tx_id TEXT, actor TEXT,
       entity TEXT, entity_id TEXT, project_id TEXT, action TEXT, data TEXT, created_at INTEGER)`,
    `CREATE TABLE applied_tx(tx_id TEXT PRIMARY KEY, sync_id INTEGER, result TEXT, created_at INTEGER)${
      c.appliedWithoutRowid ? " WITHOUT ROWID" : ""
    }`,
    `CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT)`,
  );
  if (c.phase === 2) {
    s.push(`CREATE TABLE labels(id TEXT PRIMARY KEY, name TEXT, color TEXT, archived_at INTEGER)`);
    s.push(
      `CREATE TABLE issue_labels(issue_id TEXT, label_id TEXT, PRIMARY KEY(issue_id, label_id))${
        c.issueLabels === "norowid" ? " WITHOUT ROWID" : ""
      }`,
    );
    if (c.comments === "rowid") {
      s.push(`CREATE TABLE comments(id TEXT PRIMARY KEY, issue_id TEXT, project_id TEXT, author_id TEXT, body TEXT,
                created_at INTEGER, updated_at INTEGER)`);
    } else {
      s.push(`CREATE TABLE comments(id TEXT PRIMARY KEY, issue_id TEXT, project_id TEXT, author_id TEXT, body TEXT,
                created_at INTEGER, updated_at INTEGER) WITHOUT ROWID`);
      s.push(`CREATE INDEX comments_issue ON comments(issue_id, created_at)`);
    }
    if (c.activity === "rowid") {
      s.push(`CREATE TABLE activity(id TEXT PRIMARY KEY, issue_id TEXT, project_id TEXT, actor TEXT, field TEXT,
                from_value TEXT, to_value TEXT, created_at INTEGER)`);
      s.push(`CREATE INDEX activity_issue ON activity(issue_id, created_at)`);
    } else {
      s.push(`CREATE TABLE activity(id TEXT NOT NULL, issue_id TEXT NOT NULL, project_id TEXT, actor TEXT, field TEXT,
                from_value TEXT, to_value TEXT, created_at INTEGER NOT NULL,
                PRIMARY KEY(issue_id, created_at, id)) WITHOUT ROWID`);
    }
  }
  const opts = [...c.ftsOptions, TOKENIZE].join(", ");
  switch (c.fts) {
    case "none":
      break;
    case "ext":
    case "ext-of":
      s.push(`CREATE VIRTUAL TABLE issues_fts USING fts5(title, description, content='issues', content_rowid='rowid', ${opts})`);
      s.push(`CREATE TRIGGER issues_fts_ai AFTER INSERT ON issues BEGIN
                INSERT INTO issues_fts(rowid, title, description) VALUES (new.rowid, new.title, new.description); END`);
      s.push(`CREATE TRIGGER issues_fts_ad AFTER DELETE ON issues BEGIN
                INSERT INTO issues_fts(issues_fts, rowid, title, description) VALUES ('delete', old.rowid, old.title, old.description); END`);
      s.push(`CREATE TRIGGER issues_fts_au AFTER UPDATE ${c.fts === "ext-of" ? "OF title, description " : ""}ON issues BEGIN
                INSERT INTO issues_fts(issues_fts, rowid, title, description) VALUES ('delete', old.rowid, old.title, old.description);
                INSERT INTO issues_fts(rowid, title, description) VALUES (new.rowid, new.title, new.description); END`);
      break;
    case "contentless":
      s.push(`CREATE VIRTUAL TABLE issues_fts USING fts5(title, description, content='', contentless_delete=1, ${opts})`);
      s.push(`CREATE TRIGGER issues_fts_ai AFTER INSERT ON issues BEGIN
                INSERT INTO issues_fts(rowid, title, description) VALUES (new.rowid, new.title, new.description); END`);
      s.push(`CREATE TRIGGER issues_fts_ad AFTER DELETE ON issues BEGIN
                DELETE FROM issues_fts WHERE rowid = old.rowid; END`);
      s.push(`CREATE TRIGGER issues_fts_au AFTER UPDATE OF title, description ON issues BEGIN
                UPDATE issues_fts SET title = new.title, description = new.description WHERE rowid = new.rowid; END`);
      break;
    case "regular":
      s.push(`CREATE VIRTUAL TABLE issues_fts USING fts5(title, description, ${opts})`);
      s.push(`CREATE TRIGGER issues_fts_ai AFTER INSERT ON issues BEGIN
                INSERT INTO issues_fts(rowid, title, description) VALUES (new.rowid, new.title, new.description); END`);
      s.push(`CREATE TRIGGER issues_fts_ad AFTER DELETE ON issues BEGIN
                DELETE FROM issues_fts WHERE rowid = old.rowid; END`);
      s.push(`CREATE TRIGGER issues_fts_au AFTER UPDATE OF title, description ON issues BEGIN
                UPDATE issues_fts SET title = new.title, description = new.description WHERE rowid = new.rowid; END`);
      break;
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Transaction kinds, modelled on Task 1.6 (apply order) and Task 2.1 (one activity row per changed issue field).

export const P1_KINDS = [
  "issue.create",
  "issue.update:title",
  "issue.update:state",
  "issue.update:assignee",
  "issue.update:description",
  "issue.update:all",
] as const;
export const P2_KINDS = [
  ...P1_KINDS,
  "issue.update:priority",
  "comment.create",
  "comment.create:long",
  "comment.update",
  "issue.addLabel",
  "issue.removeLabel",
  "issue.delete",
  "label.create",
  "label.update",
] as const;
export type Kind = (typeof P2_KINDS)[number];

/** Description length for `issue.update:description` and body length for `comment.create:long`. */
export const LONG_DESCRIPTION = 2_000;
export const LONG_COMMENT = 10_000;
