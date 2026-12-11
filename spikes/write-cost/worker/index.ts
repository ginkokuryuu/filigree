// Spike 0.8: SQLite rows written per edit, on the Free plan's 100,000 rows written a day.
// Throwaway code. Never deployed: scripts/run.ts starts it locally (wrangler `unstable_startWorker`, i.e. workerd
// plus miniflare), drives it over fetch, and disposes it.
//
// One CostObject instance per schema configuration. Each transaction is one RPC call, so it commits (and FTS5
// flushes its pending index data) before the next call, as in production where each `submit` is one invocation.
// Every statement's `cursor.rowsWritten` is summed, as Task 1.6 will do. For FTS5 configurations the object also
// diffs the FTS5 shadow tables after each transaction (`shadowDiff`), because FTS5 writes its shadow tables
// through its own internal statements, which no user cursor sees.
import { DurableObject } from "cloudflare:workers";
import { generateWorkspace, mulberry32 } from "../../../tools/seed/src/generate.ts";
import { CONNECTORS, VERBS, WORDS } from "../../../tools/seed/src/words.ts";
import { CONFIGS, LONG_COMMENT, LONG_DESCRIPTION, schemaSql, TOKENIZE, type Config, type Kind } from "./configs.ts";


/** `removed`: index entries the statement deletes, which `rowsWritten` does not count (see `removedEntries`). */
type Step = { label: string; rows: number; removed: number };
type Row = Record<string, SqlStorageValue>;

export type TxResult = { kind: string; total: number; removed: number; steps: Step[]; textChars: number };
export type ShadowDiff = {
  /** Rows inserted, changed or deleted, per shadow table. */
  tables: Record<string, number>;
  rows: number;
  /** Bytes of _data blocks inserted or changed. */
  dataBytes: number;
};

function fnv(bytes: Uint8Array): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i]!;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}
function valueKey(v: SqlStorageValue): string {
  if (v instanceof ArrayBuffer) {
    const b = new Uint8Array(v);
    return `b${b.length}:${fnv(b)}`;
  }
  return `v:${String(v)}`;
}
function hex(v: SqlStorageValue): string {
  if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v), (x) => x.toString(16).padStart(2, "0")).join("");
  return String(v);
}

type Snapshot = Map<string, Map<string, string>>;

export class CostObject extends DurableObject {
  private cfg: Config | null = null;
  private rand: () => number = mulberry32(42);
  private shadowPrev: Snapshot | null = null;
  private actor = "";
  private now = Date.UTC(2026, 11, 1);

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  private config(): Config {
    if (this.cfg) return this.cfg;
    const name = this.sql.exec(`SELECT value FROM meta WHERE key = 'config'`).one().value as string;
    const c = CONFIGS.find((x) => x.name === name);
    if (!c) throw new Error(`unknown config ${name}`);
    this.cfg = c;
    this.actor = this.sql.exec(`SELECT user_id FROM members WHERE role = 'owner'`).one().user_id as string;
    return c;
  }

  // --- text -----------------------------------------------------------------------------------------------------
  private pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.rand() * xs.length)] as T;
  }
  private words(n: number): string {
    return Array.from({ length: n }, () => this.pick(WORDS)).join(" ");
  }
  private title(): string {
    const w = `${this.pick(VERBS)} ${this.words(1 + Math.floor(this.rand() * 2))} ${this.pick(CONNECTORS)} ${this.words(2)}`;
    return w.charAt(0).toUpperCase() + w.slice(1);
  }
  /** Prose of exactly `len` characters: sentences of 6–14 tracker words. */
  private text(len: number): string {
    let s = "";
    while (s.length < len) {
      const w = this.words(6 + Math.floor(this.rand() * 9));
      s += `${w.charAt(0).toUpperCase()}${w.slice(1)}. `;
    }
    return s.slice(0, len);
  }

  // --- setup ----------------------------------------------------------------------------------------------------
  /**
   * Creates the schema and loads a baseline workspace from the repo's seed generator (tools/seed): `projects` ×
   * `issuesPerProject` issues with realistic titles and descriptions, 40 members, 5 states per project, 10 labels.
   * With `labelsPerIssue`, each issue also gets 0..labelsPerIssue labels (for the query-cost dataset).
   */
  setup(name: string, projects: number, issuesPerProject: number, labelsPerIssue: number) {
    const c = CONFIGS.find((x) => x.name === name);
    if (!c) throw new Error(`unknown config ${name}`);
    const sql = this.sql;
    let schemaRows = 0;
    for (const q of schemaSql(c)) schemaRows += sql.exec(q).rowsWritten;
    sql.exec(`INSERT INTO meta(key, value) VALUES ('config', ?), ('pruned_floor', '0'), ('workspace_id', 'ws'), ('seeded', ?)`,
      name, String(projects * issuesPerProject));

    const seed = generateWorkspace({
      seed: 1,
      projects,
      issuesPerProject,
      commentsPerIssue: [0, 0],
      activityPerIssue: [0, 0],
      members: 40,
    });
    let issueRows = 0;
    let labelRows = 0;
    this.ctx.storage.transactionSync(() => {
      for (const m of seed.members)
        sql.exec(`INSERT INTO members VALUES (?,?,?,?,?)`, m.user_id, m.role, m.name, m.image, m.joined_at);
      for (const p of seed.projects)
        sql.exec(
          `INSERT INTO projects VALUES (?,?,?,?,?,?,?)`,
          p.id, p.key, p.name, p.visibility, p.issue_counter, p.created_at, p.archived_at,
        );
      for (const s of seed.workflowStates)
        sql.exec(`INSERT INTO workflow_states VALUES (?,?,?,?,?)`, s.id, s.project_id, s.name, s.category, s.position);
      for (const i of seed.issues) {
        const cols = [i.id, i.project_id, i.number, i.title, i.description, i.state_id, i.assignee_id, i.creator_id, i.created_at, i.updated_at];
        issueRows +=
          c.phase === 2
            ? sql.exec(`INSERT INTO issues(id, project_id, number, title, description, state_id, assignee_id, creator_id,
                 created_at, updated_at, priority) VALUES (?,?,?,?,?,?,?,?,?,?,?)`, ...cols, i.priority).rowsWritten
            : sql.exec(`INSERT INTO issues(id, project_id, number, title, description, state_id, assignee_id, creator_id,
                 created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`, ...cols).rowsWritten;
      }
      if (c.phase === 2) {
        for (let l = 0; l < 10; l++)
          sql.exec(`INSERT INTO labels VALUES (?,?,?,NULL)`, `label-${l}`, this.words(1), `#${(l * 1118481).toString(16).padStart(6, "0")}`);
        if (labelsPerIssue > 0) {
          const r = mulberry32(7);
          for (const i of seed.issues) {
            const n = Math.floor(r() * (labelsPerIssue + 1));
            const chosen = new Set<number>();
            for (let k = 0; k < n; k++) chosen.add(Math.floor(r() * 10));
            for (const l of chosen) labelRows += sql.exec(`INSERT INTO issue_labels VALUES (?,?)`, i.id, `label-${l}`).rowsWritten;
          }
        }
      }
    });
    this.cfg = c;
    this.actor = seed.members[0]!.user_id;
    this.rand = mulberry32(42);
    return { schemaRows, issues: seed.issues.length, issueRows, issueRowsPerIssue: issueRows / seed.issues.length, labelRows };
  }

  // --- transactions ---------------------------------------------------------------------------------------------
  /** Runs one transaction of `kind` the way Task 1.6 applies it and returns the summed `rowsWritten`, per statement. */
  tx(kind: Kind, round: number, descriptionLength?: number): TxResult {
    const c = this.config();
    const sql = this.sql;
    const steps: Step[] = [];
    let textChars = 0;
    const run = (label: string, q: string, ...b: unknown[]): Row[] => {
      const cur = sql.exec(q, ...b);
      const rows = cur.toArray();
      steps.push({ label, rows: cur.rowsWritten, removed: this.removedEntries(q, cur.rowsWritten) });
      return rows;
    };
    const txId = crypto.randomUUID();
    this.now += 60_000;
    const now = this.now;
    const actorJson = JSON.stringify({ userId: this.actor, via: null });
    let lastSyncId = 0;
    const syncLog = (entity: string, entityId: string, projectId: string | null, action: string, data: unknown) => {
      const r = run(
        `sync_log (${entity} ${action})`,
        `INSERT INTO sync_log(tx_id, actor, entity, entity_id, project_id, action, data, created_at)
           VALUES (?,?,?,?,?,?,?,?) RETURNING sync_id`,
        txId, actorJson, entity, entityId, projectId, action, JSON.stringify(data), now,
      );
      lastSyncId = r[0]!.sync_id as number;
    };
    const activity = (issueId: string, projectId: string, field: string, from: unknown, to: unknown) => {
      if (c.phase !== 2) return;
      run(
        `activity (${field})`,
        `INSERT INTO activity(id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?,?,?,?,?,?,?,?)`,
        crypto.randomUUID(), issueId, projectId, actorJson, field,
        from === null || from === undefined ? null : String(from), to === null || to === undefined ? null : String(to), now,
      );
    };
    // Target issue: one of the seeded issues (rowid 1..seeded), deterministic per round and salt, so that
    // issue.removeLabel in round r hits the issue issue.addLabel labelled in round r.
    const n = Number(sql.exec(`SELECT value FROM meta WHERE key = 'seeded'`).one().value);
    const pickIssue = (salt: number): Row =>
      sql.exec(`SELECT rowid, * FROM issues WHERE rowid = ?`, ((round * 7919 + salt * 104729) % n) + 1).one();

    this.ctx.storage.transactionSync(() => {
      // (1) idempotency check, (2) member, (3) permissions: reads only.
      run("read applied_tx", `SELECT result FROM applied_tx WHERE tx_id = ?`, txId);
      run("read member", `SELECT role FROM members WHERE user_id = ?`, this.actor);

      const updateIssue = (issue: Row, patch: Record<string, SqlStorageValue>) => {
        const fields = Object.keys(patch);
        run(
          `UPDATE issues (${fields.join(", ")}, updated_at)`,
          `UPDATE issues SET ${fields.map((f) => `${f} = ?`).join(", ")}, updated_at = ? WHERE id = ?`,
          ...fields.map((f) => patch[f]), now, issue.id,
        );
        for (const f of fields) activity(issue.id as string, issue.project_id as string, f, issue[f], patch[f]);
        syncLog("issue", issue.id as string, issue.project_id as string, "update", { ...patch, updated_at: now });
      };
      const touchIssue = (issue: Row) => {
        run(`UPDATE issues (updated_at)`, `UPDATE issues SET updated_at = ? WHERE id = ?`, now, issue.id);
      };
      const otherState = (issue: Row) =>
        sql.exec(`SELECT id FROM workflow_states WHERE project_id = ? AND id <> ? ORDER BY position LIMIT 1 OFFSET ?`,
          issue.project_id, issue.state_id, round % 4).one().id as string;
      const otherAssignee = (issue: Row) =>
        sql.exec(`SELECT user_id FROM members WHERE user_id IS NOT ? ORDER BY user_id LIMIT 1 OFFSET ?`,
          issue.assignee_id, round % 39).one().user_id as string;

      const [op, variant] = kind.split(":") as [string, string | undefined];
      if (op === "issue.create") {
        const project = sql.exec(`SELECT id FROM projects ORDER BY id LIMIT 1 OFFSET ?`, round % 2).one();
        run("read project (visibility)", `SELECT visibility FROM projects WHERE id = ?`, project.id);
        const num = run(
          "UPDATE projects.issue_counter",
          `UPDATE projects SET issue_counter = issue_counter + 1 WHERE id = ? RETURNING issue_counter`,
          project.id,
        )[0]!.issue_counter as number;
        const state = run(
          "read first unstarted state",
          `SELECT id FROM workflow_states WHERE project_id = ? AND category = 'unstarted' ORDER BY position LIMIT 1`,
          project.id,
        )[0]!.id as string;
        const id = crypto.randomUUID();
        const title = this.title();
        const description = this.text(313 - title.length);
        textChars = title.length + description.length;
        const row: Record<string, SqlStorageValue> = {
          id, project_id: project.id!, number: num, title, description, state_id: state, assignee_id: null,
          creator_id: this.actor, created_at: now, updated_at: now,
        };
        if (c.phase === 2) row.priority = 0;
        const cols = Object.keys(row);
        run(`INSERT issues`, `INSERT INTO issues(${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...cols.map((k) => row[k]));
        syncLog("issue", id, project.id as string, "insert", row);
      } else if (op === "issue.update") {
        const issue = pickIssue(1);
        run("read issue", `SELECT * FROM issues WHERE id = ?`, issue.id);
        const patch: Record<string, SqlStorageValue> = {};
        if (variant === "title" || variant === "all") patch.title = this.title();
        if (variant === "description" || variant === "all")
          patch.description = this.text(descriptionLength ?? LONG_DESCRIPTION);
        if (variant === "state" || variant === "all") patch.state_id = otherState(issue);
        if (variant === "assignee" || variant === "all") patch.assignee_id = otherAssignee(issue);
        if (variant === "priority" || (variant === "all" && c.phase === 2)) patch.priority = (((issue.priority as number) ?? 0) + 1) % 5;
        textChars = String(patch.title ?? "").length + String(patch.description ?? "").length;
        updateIssue(issue, patch);
      } else if (op === "issue.delete") {
        const issue = pickIssue(2);
        run(`UPDATE issues (deleted_at, deleted_by, updated_at)`,
          `UPDATE issues SET deleted_at = ?, deleted_by = ?, updated_at = ? WHERE id = ?`, now, this.actor, now, issue.id);
        activity(issue.id as string, issue.project_id as string, "deleted_at", null, now);
        syncLog("issue", issue.id as string, issue.project_id as string, "update", { deleted_at: now, deleted_by: this.actor, updated_at: now });
      } else if (op === "comment.create") {
        const issue = pickIssue(3);
        const body = this.text(variant === "long" ? LONG_COMMENT : 150);
        textChars = body.length;
        const id = crypto.randomUUID();
        run("INSERT comments", `INSERT INTO comments(id, issue_id, project_id, author_id, body, created_at, updated_at) VALUES (?,?,?,?,?,?,?)`,
          id, issue.id, issue.project_id, this.actor, body, now, now);
        touchIssue(issue);
        syncLog("comment", id, issue.project_id as string, "insert",
          { id, issue_id: issue.id, project_id: issue.project_id, author_id: this.actor, body, created_at: now, updated_at: now });
        syncLog("issue", issue.id as string, issue.project_id as string, "update", { updated_at: now });
      } else if (op === "comment.update") {
        let cm = sql.exec(`SELECT id, project_id FROM comments ORDER BY created_at DESC LIMIT 1`).toArray()[0];
        if (!cm) throw new Error("comment.update needs a comment; run comment.create first");
        const body = this.text(150);
        textChars = body.length;
        run("read comment (author)", `SELECT author_id FROM comments WHERE id = ?`, cm.id);
        run("UPDATE comments (body, updated_at)", `UPDATE comments SET body = ?, updated_at = ? WHERE id = ?`, body, now, cm.id);
        syncLog("comment", cm.id as string, cm.project_id as string, "update", { body, updated_at: now });
      } else if (op === "issue.addLabel" || op === "issue.removeLabel") {
        const issue = pickIssue(4);
        const label = `label-${round % 10}`;
        if (op === "issue.addLabel") {
          run("INSERT issue_labels", `INSERT OR IGNORE INTO issue_labels(issue_id, label_id) VALUES (?, ?)`, issue.id, label);
        } else {
          // Removes the label the same round's addLabel put on the same issue.
          run("DELETE issue_labels", `DELETE FROM issue_labels WHERE issue_id = ? AND label_id = ?`, issue.id, label);
        }
        touchIssue(issue);
        activity(issue.id as string, issue.project_id as string, "labels",
          op === "issue.addLabel" ? null : label, op === "issue.addLabel" ? label : null);
        syncLog("issue_label", `${issue.id}:${label}`, issue.project_id as string,
          op === "issue.addLabel" ? "insert" : "delete", { issue_id: issue.id, label_id: label });
        syncLog("issue", issue.id as string, issue.project_id as string, "update", { updated_at: now });
      } else if (op === "label.create") {
        const id = `label-new-${round}-${crypto.randomUUID()}`;
        run("INSERT labels", `INSERT INTO labels(id, name, color, archived_at) VALUES (?,?,?,NULL)`, id, this.words(1), "#aabbcc");
        syncLog("label", id, null, "insert", { id });
      } else if (op === "label.update") {
        run("UPDATE labels (name)", `UPDATE labels SET name = ? WHERE id = ?`, this.words(1), `label-${round % 10}`);
        syncLog("label", `label-${round % 10}`, null, "update", {});
      } else {
        throw new Error(`unknown kind ${kind}`);
      }
      // (7) applied_tx
      run("INSERT applied_tx", `INSERT INTO applied_tx(tx_id, sync_id, result, created_at) VALUES (?,?,?,?)`,
        txId, lastSyncId, JSON.stringify({ ok: true, syncId: lastSyncId }), now);
    });
    return {
      kind,
      total: steps.reduce((a, s) => a + s.rows, 0),
      removed: steps.reduce((a, s) => a + s.removed, 0),
      steps,
      textChars,
    };
  }

  // --- FTS5 shadow tables ---------------------------------------------------------------------------------------
  private snapshot(): Snapshot {
    const sql = this.sql;
    const snap: Snapshot = new Map();
    const tables = sql
      .exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'issues_fts_%'`)
      .toArray()
      .map((r) => r.name as string);
    for (const t of tables) {
      const m = new Map<string, string>();
      for (const r of sql.exec(`SELECT * FROM ${t}`)) {
        const vals = Object.values(r);
        // _idx is WITHOUT ROWID with PRIMARY KEY (segid, term); _config with PRIMARY KEY (k); the rest have `id`.
        if (t.endsWith("_idx")) m.set(`${vals[0]}:${hex(vals[1]!)}`, valueKey(vals[2]!));
        else m.set(String(vals[0]), vals.slice(1).map(valueKey).join("|"));
      }
      snap.set(t, m);
    }
    return snap;
  }
  /** Rows of the FTS5 shadow tables inserted, changed or deleted since the previous call. */
  shadowDiff(): ShadowDiff | null {
    const c = this.config();
    if (c.fts === "none") return null;
    const next = this.snapshot();
    const prev = this.shadowPrev;
    this.shadowPrev = next;
    if (!prev) return null;
    const tables: Record<string, number> = {};
    let rows = 0;
    let dataBytes = 0;
    for (const [t, m] of next) {
      const p = prev.get(t) ?? new Map<string, string>();
      let changed = 0;
      for (const [k, v] of m) {
        if (p.get(k) !== v) {
          changed++;
          if (t.endsWith("_data")) {
            const b = /^b(\d+):/.exec(v);
            if (b) dataBytes += Number(b[1]);
          }
        }
      }
      for (const k of p.keys()) if (!m.has(k)) changed++;
      tables[t.replace("issues_fts_", "")] = changed;
      rows += changed;
    }
    return { tables, rows, dataBytes };
  }

  ftsSize() {
    const c = this.config();
    if (c.fts === "none") return null;
    const sql = this.sql;
    const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'issues_fts_%'`).toArray().map((r) => r.name as string);
    const out: Record<string, number> = {};
    for (const t of tables) out[t.replace("issues_fts_", "")] = sql.exec(`SELECT count(*) n FROM ${t}`).one().n as number;
    const bytes = sql.exec(`SELECT coalesce(sum(length(block)), 0) b FROM issues_fts_data`).one().b as number;
    return { rows: out, dataBytes: bytes };
  }

  // --- query cost of the issue indexes --------------------------------------------------------------------------
  queries() {
    this.config();
    const sql = this.sql;
    const web = sql.exec(`SELECT id FROM projects WHERE key = 'WEB'`).one().id as string;
    const webOpen = sql
      .exec(`SELECT id FROM workflow_states WHERE project_id = ? AND category IN ('unstarted', 'started')`, web)
      .toArray()
      .map((r) => r.id as string);
    const allOpen = sql
      .exec(`SELECT id FROM workflow_states WHERE category IN ('unstarted', 'started')`)
      .toArray()
      .map((r) => r.id as string);
    // A member with an average number of assigned issues.
    const me = sql
      .exec(`SELECT assignee_id FROM issues WHERE assignee_id IS NOT NULL GROUP BY assignee_id ORDER BY count(*) DESC LIMIT 1 OFFSET 20`)
      .one().assignee_id as string;
    const maxUpdated = sql.exec(`SELECT max(updated_at) m FROM issues`).one().m as number;
    const weekAgo = maxUpdated - 7 * 86_400_000;
    const marks = (n: number) => Array(n).fill("?").join(", ");
    const qs: { name: string; filter: string; sql: string; params: unknown[] }[] = [
      {
        name: "board",
        filter: "project + state IN (open), newest first",
        sql: `SELECT * FROM issues WHERE project_id = ? AND state_id IN (${marks(webOpen.length)}) ORDER BY updated_at DESC, id LIMIT 50`,
        params: [web, ...webOpen],
      },
      {
        name: "project list",
        filter: "project, newest first",
        sql: `SELECT * FROM issues WHERE project_id = ? ORDER BY updated_at DESC, id LIMIT 50`,
        params: [web],
      },
      {
        name: "my issues",
        filter: "assignee = me + state IN (open, all projects), newest first",
        sql: `SELECT * FROM issues WHERE assignee_id = ? AND state_id IN (${marks(allOpen.length)}) ORDER BY updated_at DESC, id LIMIT 50`,
        params: [me, ...allOpen],
      },
      {
        name: "assignee in project",
        filter: "project + assignee = me, newest first",
        sql: `SELECT * FROM issues WHERE project_id = ? AND assignee_id = ? ORDER BY updated_at DESC, id LIMIT 50`,
        params: [web, me],
      },
      {
        name: "recent (workspace)",
        filter: "updated: >now-7d, newest first",
        sql: `SELECT * FROM issues WHERE updated_at >= ? ORDER BY updated_at DESC, id LIMIT 50`,
        params: [weekAgo],
      },
      {
        name: "workspace newest",
        filter: "no filter, newest first (default search sort)",
        sql: `SELECT * FROM issues ORDER BY updated_at DESC, id LIMIT 50`,
        params: [],
      },
      {
        name: "spec example (no text)",
        filter: "project + assignee + state IN + label NOT IN + updated >=",
        sql: `SELECT * FROM issues i WHERE i.project_id = ? AND i.assignee_id = ? AND i.state_id IN (${marks(webOpen.length)})
                AND i.id NOT IN (SELECT issue_id FROM issue_labels WHERE label_id = ?) AND i.updated_at >= ?
                ORDER BY i.updated_at DESC, i.id LIMIT 50`,
        params: [web, me, ...webOpen, "label-3", weekAgo - 200 * 86_400_000],
      },
      {
        name: "label filter",
        filter: "label = x, newest first",
        sql: `SELECT * FROM issues i WHERE i.id IN (SELECT issue_id FROM issue_labels WHERE label_id = ?) ORDER BY i.updated_at DESC, i.id LIMIT 50`,
        params: ["label-3"],
      },
    ];
    return qs.map((q) => {
      const plan = sql.exec(`EXPLAIN QUERY PLAN ${q.sql}`, ...q.params).toArray().map((r) => String(r.detail));
      const cur = sql.exec(q.sql, ...q.params);
      const rows = cur.toArray().length;
      return { name: q.name, filter: q.filter, plan, rowsRead: cur.rowsRead, rows };
    });
  }

  // --- counter semantics, sync_log/applied_tx pruning -----------------------------------------------------------
  semantics() {
    const sql = this.sql;
    const out: { probe: string; rowsWritten: number }[] = [];
    const w = (probe: string, q: string, ...b: unknown[]) => {
      try {
        const cur = sql.exec(q, ...b);
        cur.toArray();
        out.push({ probe, rowsWritten: cur.rowsWritten });
      } catch (e) {
        throw new Error(`${probe}: ${String(e)}`);
      }
    };
    sql.exec(`CREATE TABLE t(id TEXT PRIMARY KEY, a INT, b INT, c INT)`);
    sql.exec(`CREATE INDEX t_a ON t(a)`);
    sql.exec(`CREATE INDEX t_ab ON t(a, b)`);
    w("INSERT, rowid table, TEXT PRIMARY KEY + 2 indexes", `INSERT INTO t VALUES ('x', 1, 1, 1)`);
    w("UPDATE a column in no index", `UPDATE t SET c = 2 WHERE id = 'x'`);
    w("UPDATE a column in 1 index (b)", `UPDATE t SET b = 2 WHERE id = 'x'`);
    w("UPDATE a column in 2 indexes (a)", `UPDATE t SET a = 2 WHERE id = 'x'`);
    w("UPDATE a column in 2 indexes to its current value", `UPDATE t SET a = 2 WHERE id = 'x'`);
    w("UPDATE matching no row", `UPDATE t SET a = 3 WHERE id = 'nope'`);
    w("DELETE one row (3 index entries)", `DELETE FROM t WHERE id = 'x'`);
    sql.exec(`CREATE TABLE wr(id TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID`);
    w("INSERT, WITHOUT ROWID, TEXT PRIMARY KEY", `INSERT INTO wr VALUES ('x', 'v')`);
    w("DELETE, WITHOUT ROWID", `DELETE FROM wr WHERE id = 'x'`);
    sql.exec(`CREATE TABLE wri(id TEXT PRIMARY KEY, k TEXT, v TEXT) WITHOUT ROWID`);
    sql.exec(`CREATE INDEX wri_k ON wri(k)`);
    w("INSERT, WITHOUT ROWID + 1 index", `INSERT INTO wri VALUES ('x', 'k', 'v')`);
    sql.exec(`CREATE TABLE ri(id TEXT PRIMARY KEY, k TEXT, v TEXT)`);
    sql.exec(`CREATE INDEX ri_k ON ri(k)`);
    w("INSERT, rowid table, TEXT PRIMARY KEY + 1 index", `INSERT INTO ri VALUES ('x', 'k', 'v')`);
    sql.exec(`CREATE TABLE ai(id INTEGER PRIMARY KEY AUTOINCREMENT, v TEXT)`);
    sql.exec(`CREATE TABLE pk(id INTEGER PRIMARY KEY, v TEXT)`);
    w("INSERT, INTEGER PRIMARY KEY AUTOINCREMENT (sync_log as in 1.5)", `INSERT INTO ai(v) VALUES ('x')`);
    w("INSERT, INTEGER PRIMARY KEY", `INSERT INTO pk(v) VALUES ('x')`);
    w("INSERT ... RETURNING, INTEGER PRIMARY KEY", `INSERT INTO pk(v) VALUES ('x') RETURNING id`);
    w("INSERT OR IGNORE that conflicts", `INSERT OR IGNORE INTO wr VALUES ('y', 'v'), ('y', 'w')`);
    sql.exec(`CREATE TABLE trg_log(x)`);
    sql.exec(`CREATE TRIGGER pk_ai AFTER INSERT ON pk BEGIN INSERT INTO trg_log VALUES (new.id); END`);
    w("INSERT that fires a trigger writing 1 row", `INSERT INTO pk(v) VALUES ('x')`);
    sql.exec(`CREATE VIRTUAL TABLE f USING fts5(a, ${TOKENIZE})`);
    w("FTS5 INSERT, 10 characters", `INSERT INTO f(rowid, a) VALUES (1, ?)`, this.text(10));
    w("FTS5 INSERT, 100,000 characters", `INSERT INTO f(rowid, a) VALUES (2, ?)`, this.text(100_000));
    w("FTS5 DELETE of the 100,000-character row", `DELETE FROM f WHERE rowid = 2`);
    w("FTS5 'optimize' (merges all segments)", `INSERT INTO f(f) VALUES ('optimize')`);
    return out;
  }

  // --- index entries removed (not counted by rowsWritten) --------------------------------------------------------
  private indexCache = new Map<string, { withoutRowid: boolean; indexes: { origin: string; cols: string[] }[] }>();
  /** The table's B-tree indexes from the live schema (pragma_index_list / pragma_index_info). */
  private tableIndexes(table: string) {
    const hit = this.indexCache.get(table);
    if (hit) return hit;
    const sql = this.sql;
    const ddl = String(sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, table).one().sql);
    const byName = new Map<string, { origin: string; cols: string[] }>();
    for (const r of sql.exec(
      `SELECT il.name AS idx, il.origin AS origin, ii.name AS col FROM pragma_index_list(?) il, pragma_index_info(il.name) ii`,
      table,
    )) {
      const e = byName.get(r.idx as string) ?? { origin: r.origin as string, cols: [] };
      e.cols.push(r.col as string);
      byName.set(r.idx as string, e);
    }
    const v = { withoutRowid: /WITHOUT\s+ROWID/i.test(ddl), indexes: [...byName.values()] };
    this.indexCache.set(table, v);
    return v;
  }
  /** Index entries a statement removes, derived from its SQL and the live schema. `rowsWritten` counts index
   *  entries inserted but not those removed: an UPDATE removes the old entry from every index that holds a SET
   *  column; a DELETE removes one entry per secondary index (and the TEXT PRIMARY KEY autoindex of a rowid table)
   *  per deleted row. The FTS5 table and its triggers touch no B-tree index. Statements here change one row by key. */
  private removedEntries(q: string, rowsWritten: number): number {
    const up = /^\s*UPDATE\s+(\w+)\s+SET\s+([\s\S]+?)\s+WHERE\s/i.exec(q);
    if (up) {
      if (rowsWritten === 0) return 0;
      const cols = up[2]!.split(",").map((s) => s.split("=")[0]!.trim());
      const t = this.tableIndexes(up[1]!);
      return t.indexes.filter((i) => !(t.withoutRowid && i.origin === "pk") && i.cols.some((col) => cols.includes(col))).length;
    }
    const del = /^\s*DELETE\s+FROM\s+(\w+)/i.exec(q);
    if (del) {
      const t = this.tableIndexes(del[1]!);
      return rowsWritten * t.indexes.filter((i) => !(t.withoutRowid && i.origin === "pk")).length;
    }
    return 0;
  }
  /** Index entries removed per row when Task 4.2 deletes a sync_log row and an applied_tx row. */
  pruneRemoved() {
    this.config();
    return {
      sync_log: this.removedEntries("DELETE FROM sync_log", 1),
      applied_tx: this.removedEntries("DELETE FROM applied_tx", 1),
    };
  }

  /** Which free-text shapes Task 3.4 generates still work under each `detail=` option. */
  phrase() {
    const sql = this.sql;
    const out: { detail: string; query: string; result: string }[] = [];
    for (const d of ["full", "column", "none"]) {
      sql.exec(`CREATE VIRTUAL TABLE ph_${d} USING fts5(a, detail=${d}, ${TOKENIZE})`);
      sql.exec(`INSERT INTO ph_${d}(rowid, a) VALUES (1, 'the foo-bar login bug')`);
      for (const q of [`"login"`, `"login" "bug"`, `"foo-bar"`, `"login bug"`]) {
        let result: string;
        try {
          result = `${sql.exec(`SELECT count(*) n FROM ph_${d} WHERE ph_${d} MATCH ?`, q).one().n} match`;
        } catch (e) {
          result = String(e).replace(/^Error: /, "");
        }
        out.push({ detail: d, query: q, result });
      }
    }
    return out;
  }

  prune() {
    const sql = this.sql;
    const out: { probe: string; rows: number; rowsWritten: number }[] = [];
    sql.exec(`CREATE TABLE log_ai(sync_id INTEGER PRIMARY KEY AUTOINCREMENT, data TEXT, created_at INTEGER)`);
    sql.exec(`CREATE TABLE log_pk(sync_id INTEGER PRIMARY KEY, data TEXT, created_at INTEGER)`);
    sql.exec(`CREATE TABLE tx_rowid(tx_id TEXT PRIMARY KEY, sync_id INTEGER, result TEXT, created_at INTEGER)`);
    sql.exec(`CREATE TABLE tx_norowid(tx_id TEXT PRIMARY KEY, sync_id INTEGER, result TEXT, created_at INTEGER) WITHOUT ROWID`);
    this.ctx.storage.transactionSync(() => {
      for (let i = 1; i <= 1000; i++) {
        sql.exec(`INSERT INTO log_ai(data, created_at) VALUES ('{}', ?)`, i);
        sql.exec(`INSERT INTO log_pk(data, created_at) VALUES ('{}', ?)`, i);
        const id = crypto.randomUUID();
        sql.exec(`INSERT INTO tx_rowid VALUES (?, ?, '{}', ?)`, id, i, i);
        sql.exec(`INSERT INTO tx_norowid VALUES (?, ?, '{}', ?)`, id, i, i);
      }
    });
    const del = (probe: string, q: string, ...b: unknown[]) => {
      const cur = sql.exec(q, ...b);
      cur.toArray();
      out.push({ probe, rows: 500, rowsWritten: cur.rowsWritten });
    };
    del("DELETE 500 oldest sync_log rows (AUTOINCREMENT)", `DELETE FROM log_ai WHERE sync_id <= 500`);
    del("DELETE 500 oldest sync_log rows (INTEGER PRIMARY KEY)", `DELETE FROM log_pk WHERE sync_id <= 500`);
    del("DELETE 500 oldest applied_tx rows (rowid table)", `DELETE FROM tx_rowid WHERE sync_id <= 500`);
    del("DELETE 500 oldest applied_tx rows (WITHOUT ROWID)", `DELETE FROM tx_norowid WHERE sync_id <= 500`);
    // Id reuse without AUTOINCREMENT.
    sql.exec(`DELETE FROM log_pk WHERE sync_id < (SELECT max(sync_id) FROM log_pk)`);
    const keepNewest = sql.exec(`INSERT INTO log_pk(data, created_at) VALUES ('{}', 0) RETURNING sync_id`).one().sync_id;
    sql.exec(`DELETE FROM log_pk`);
    const afterEmpty = sql.exec(`INSERT INTO log_pk(data, created_at) VALUES ('{}', 0) RETURNING sync_id`).one().sync_id;
    sql.exec(`DELETE FROM log_ai`);
    const afterEmptyAi = sql.exec(`INSERT INTO log_ai(data, created_at) VALUES ('{}', 0) RETURNING sync_id`).one().sync_id;
    return {
      deletes: out,
      reuse: {
        "INTEGER PRIMARY KEY, prune keeps newest row (max was 1000): next id": keepNewest,
        "INTEGER PRIMARY KEY, whole log pruned (max was 1001): next id": afterEmpty,
        "AUTOINCREMENT, whole log pruned (max was 1001): next id": afterEmptyAi,
      },
    };
  }
}

type Env = { COST: DurableObjectNamespace<CostObject> };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method !== "POST") return new Response("POST {object, method, args}", { status: 405 });
    const { object, method, args } = (await req.json()) as { object: string; method: string; args: unknown[] };
    const stub = env.COST.getByName(object) as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    try {
      const fn = stub[method];
      if (typeof fn !== "function") return Response.json({ error: `no method ${method}` }, { status: 400 });
      return Response.json({ result: await fn(...args) });
    } catch (e) {
      return Response.json({ error: String((e as Error).stack ?? e) }, { status: 500 });
    }
  },
};
