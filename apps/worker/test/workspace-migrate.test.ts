import { env, runInDurableObject } from "cloudflare:test";
import { DEFAULT_WORKFLOW_STATES } from "@filigree/domain";
import { describe, expect, it } from "vitest";
import { migrate, readVersion, type Migration } from "../src/workspace/migrate";
import { TABLE_PLACEMENT, WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { undoV10, undoV11, undoV9 } from "./helpers";

const latest = WORKSPACE_MIGRATIONS.at(-1)!.version;
let n = 0;
const fresh = () => env.WORKSPACE.getByName(`migrate-test-${Date.now()}-${n++}`);

/** Back to the shape before version 8 (Task 3.8): no deletion or archive columns on issues, no partial index. */
function undoV8(sql: SqlStorage): void {
  undoV9(sql);
  sql.exec("DROP INDEX issues_deleted");
  for (const c of ["deleted_at", "deleted_by", "archived_at"]) sql.exec(`ALTER TABLE issues DROP COLUMN ${c}`);
}

const tableNames = (sql: SqlStorage) =>
  sql
    .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .toArray()
    .map((r) => r.name);

describe("workspace migrations", () => {
  it("PRAGMA user_version is not authorized in Durable Object SQLite, so the version lives in meta", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(() => sql.exec("PRAGMA user_version")).toThrow(/SQLITE_AUTH/);
      expect(() => sql.exec("PRAGMA user_version = 7")).toThrow(/SQLITE_AUTH/);
      expect(sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one().value).toBe(String(latest));
    });
  });

  it("a fresh object is at the latest version with every table", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      expect(readVersion(sql)).toBe(latest);
      expect(tableNames(sql)).toEqual(
        expect.arrayContaining([
          "projects",
          "project_members",
          "members",
          "workflow_states",
          "issues",
          "counters",
          "sync_log",
          "applied_tx",
          "meta",
          "labels",
          "issue_labels",
          "comments",
          "activity",
          "notifications",
          "attachments",
          "issues_fts",
          "saved_searches",
        ]),
      );
      expect(tableNames(sql)).not.toContain("sqlite_sequence");
      const indexes = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issues' AND name NOT LIKE 'sqlite_%'",
        )
        .toArray();
      expect(indexes).toHaveLength(5);
      // comments(issue_id, created_at) and attachments(issue_id) are the only other indexes; activity and
      // notifications are clustered on their keys.
      const others = sql
        .exec<{ name: string; tbl_name: string }>(
          "SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND tbl_name <> 'issues' AND name NOT LIKE 'sqlite_%'",
        )
        .toArray();
      expect(others).toEqual([
        { name: "comments_issue_created", tbl_name: "comments" },
        { name: "attachments_issue", tbl_name: "attachments" },
      ]);
      expect(sql.exec("SELECT name FROM pragma_table_info('issues') WHERE name = 'priority'").toArray()).toHaveLength(1);
    });
  });

  it("migrate asserts strictly ascending versions", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      const next = (version: number): Migration => ({ version, up: (s) => void s.exec(`CREATE TABLE extra_${version}_${n++} (id TEXT)`) });
      const before = tableNames(sql);
      for (const bad of [
        [...WORKSPACE_MIGRATIONS, next(latest + 2), next(latest + 1)],
        [...WORKSPACE_MIGRATIONS, next(latest + 1), next(latest + 1)],
      ]) {
        expect(() => migrate(state.storage, bad)).toThrow(/strictly ascending/);
      }
      expect(readVersion(sql)).toBe(latest);
      expect(tableNames(sql)).toEqual(before);
    });
  });

  it("an object at version 1 migrates to version 2 and keeps its issues", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      // Back to the version 1 shape: no v2 tables, no priority column, no project colour (v3), no notifications
      // (v4), no attachments (v5), no sort order (v6).
      for (const t of ["labels", "issue_labels", "comments", "activity", "notifications", "attachments"]) sql.exec(`DROP TABLE ${t}`);
      undoV8(sql);
      sql.exec("ALTER TABLE issues DROP COLUMN sort_order");
      sql.exec("ALTER TABLE issues DROP COLUMN priority");
      sql.exec("ALTER TABLE projects DROP COLUMN color");
      sql.exec("UPDATE meta SET value = '1' WHERE key = 'schema_version'");
      sql.exec("INSERT INTO issues (id, project_id, number, title) VALUES ('i1', 'p1', 1, 't')");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 1, to: latest });
      expect(sql.exec("SELECT id, priority FROM issues").toArray()).toEqual([{ id: "i1", priority: 0 }]);
      expect(tableNames(sql)).toEqual(expect.arrayContaining(["labels", "issue_labels", "comments", "activity"]));
    });
  });

  it("an object at version 2 migrates to the latest: its projects keep a null colour", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("ALTER TABLE projects DROP COLUMN color");
      sql.exec("DROP TABLE notifications");
      sql.exec("DROP TABLE attachments");
      undoV8(sql);
      sql.exec("ALTER TABLE issues DROP COLUMN sort_order");
      sql.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
      sql.exec("INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES ('p1', 'WEB', 'Web', 'workspace', 0, NULL)");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 2, to: latest });
      expect(sql.exec("SELECT id, color FROM projects").toArray()).toEqual([{ id: "p1", color: null }]);
    });
  });

  it("an object at version 3 migrates to version 4: an empty clustered notifications table", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE notifications");
      sql.exec("DROP TABLE attachments");
      undoV8(sql);
      sql.exec("ALTER TABLE issues DROP COLUMN sort_order");
      sql.exec("UPDATE meta SET value = '3' WHERE key = 'schema_version'");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 3, to: latest });
      expect(sql.exec("SELECT count(*) AS n FROM notifications").one()).toEqual({ n: 0 });
      const pk = sql
        .exec<{ name: string; pk: number }>("PRAGMA table_info(notifications)")
        .toArray()
        .filter((c) => c.pk > 0)
        .sort((a, b) => a.pk - b.pk)
        .map((c) => c.name);
      expect(pk).toEqual(["user_id", "created_at", "id"]);
      // WITHOUT ROWID and no index besides the key: one row written per notification.
      expect(sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'notifications'").one().sql).toMatch(/WITHOUT ROWID/);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notifications'").toArray()).toEqual([]);
    });
  });

  it("an object at version 4 migrates to the latest: an empty attachments table keyed by id, indexed by issue", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE attachments");
      undoV8(sql);
      sql.exec("ALTER TABLE issues DROP COLUMN sort_order");
      sql.exec("UPDATE meta SET value = '4' WHERE key = 'schema_version'");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 4, to: latest });
      expect(sql.exec("SELECT count(*) AS n FROM attachments").one()).toEqual({ n: 0 });
      expect(sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'attachments'").one().sql).toMatch(/WITHOUT ROWID/);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'attachments' AND name NOT LIKE 'sqlite_%'").toArray()).toEqual([
        { name: "attachments_issue" },
      ]);
      expect(TABLE_PLACEMENT.attachments).toBe("project");
    });
  });

  it("an object at version 9 migrates to version 10: an empty saved_searches table, old log rows reach everyone", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      undoV10(sql);
      sql.exec("UPDATE meta SET value = '9' WHERE key = 'schema_version'");
      sql.exec("INSERT INTO sync_log (tx_id, actor, entity, entity_id, project_id, action, data, created_at) VALUES ('t', '{}', 'label', 'l1', NULL, 'insert', '{}', 0)");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 9, to: latest });
      expect(sql.exec("SELECT count(*) AS n FROM saved_searches").one()).toEqual({ n: 0 });
      // WITHOUT ROWID and no index besides the key: one row written per change.
      expect(sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'saved_searches'").one().sql).toMatch(/WITHOUT ROWID/);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'saved_searches'").toArray()).toEqual([]);
      expect(sql.exec("SELECT audience FROM sync_log WHERE tx_id = 't'").toArray()).toEqual([{ audience: null }]);
      expect(TABLE_PLACEMENT.saved_searches).toBe("workspace");
    });
  });

  it("an object at version 10 migrates to version 11: an empty removed_members table, one row per removal", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      undoV11(sql);
      sql.exec("UPDATE meta SET value = '10' WHERE key = 'schema_version'");

      expect(migrate(state.storage, WORKSPACE_MIGRATIONS)).toEqual({ from: 10, to: latest });
      expect(sql.exec("SELECT count(*) AS n FROM removed_members").one()).toEqual({ n: 0 });
      expect(sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE name = 'removed_members'").one().sql).toMatch(/WITHOUT ROWID/);
      expect(sql.exec("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'removed_members'").toArray()).toEqual([]);
      expect(TABLE_PLACEMENT.removed_members).toBe("workspace");
    });
  });

  it("keeps data across a later migration", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      for (let i = 1; i <= 3; i++) {
        sql.exec("INSERT INTO issues (id, project_id, number, title) VALUES (?, 'p1', ?, 't')", `i${i}`, i);
      }
      const v2: Migration = {
        version: latest + 1,
        up: (s) => void s.exec("ALTER TABLE issues ADD COLUMN x TEXT"),
      };
      expect(migrate(state.storage, [...WORKSPACE_MIGRATIONS, v2])).toEqual({ from: latest, to: latest + 1 });
      expect(sql.exec<{ c: number }>("SELECT count(*) AS c FROM issues").one().c).toBe(3);
      expect(readVersion(sql)).toBe(latest + 1);
      expect(migrate(state.storage, [...WORKSPACE_MIGRATIONS, v2])).toEqual({
        from: latest + 1,
        to: latest + 1,
      });
    });
  });

  it("a migration that throws leaves the schema version unchanged", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      const before = tableNames(sql);
      const ok: Migration = {
        version: latest + 1,
        up: (s) => void s.exec("CREATE TABLE extra_a (id TEXT)"),
      };
      const bad: Migration = {
        version: latest + 2,
        up: () => {
          throw new Error("boom");
        },
      };
      expect(() => migrate(state.storage, [...WORKSPACE_MIGRATIONS, ok, bad])).toThrow("boom");
      expect(readVersion(sql)).toBe(latest);
      expect(tableNames(sql)).toEqual(before);
    });
  });

  it("every table is placed and project tables carry project_id", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      // FTS5's shadow tables live with their virtual table (Task 3.4), so they are exempt by name.
      const shadow = /^issues_fts_(data|idx|docsize|config)$/;
      const all = tableNames(sql);
      expect(all.filter((t) => shadow.test(t))).toEqual(["issues_fts_config", "issues_fts_data", "issues_fts_docsize", "issues_fts_idx"]);
      const tables = all.filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_") && !shadow.test(t));
      for (const t of tables) expect(TABLE_PLACEMENT, t).toHaveProperty(t);
      // An FTS5 virtual table holds no row data of its own (external content): it is exempt from the
      // project_id check and placed by its content table (rule 1; ruling 2026-12-12).
      const fts5 = new Set(
        sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE % USING fts5(%'")
          .toArray()
          .map((r) => r.name),
      );
      expect([...fts5]).toEqual(["issues_fts"]);
      expect(TABLE_PLACEMENT.issues_fts).toBe(TABLE_PLACEMENT.issues);
      for (const [t, placement] of Object.entries(TABLE_PLACEMENT)) {
        if (placement !== "project" || fts5.has(t)) continue;
        const col = sql
          .exec<{ name: string; type: string; notnull: number }>(`PRAGMA table_info(${t})`)
          .toArray()
          .find((c) => c.name === "project_id");
        expect(col, `${t}.project_id`).toMatchObject({ type: "TEXT", notnull: 1 });
      }
    });
  });
});

// Migration 7 (Review and Feedback). The object is put back to the version 6 shape: an owner and one
// project with the old five states at positions 0-4 and some issues.
const OLD_STATES: [string, string][] = [
  ["Backlog", "backlog"],
  ["Todo", "unstarted"],
  ["In Progress", "started"],
  ["Done", "completed"],
  ["Canceled", "canceled"],
];

function atVersion6(sql: SqlStorage, opts: { issues: number; states?: [string, string][]; owner?: boolean }) {
  for (const t of ["workflow_states", "projects", "members", "issues", "sync_log", "counters"]) sql.exec(`DELETE FROM ${t}`);
  sql.exec("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
  if (opts.owner !== false) sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES ('u-owner', 'owner', 'O', null, 0)");
  sql.exec("INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES ('p1', 'WEB', 'Web', 'workspace', 0, NULL)");
  (opts.states ?? OLD_STATES).forEach(([name, category], position) => {
    sql.exec("INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, 'p1', ?, ?, ?)", `s${position}`, name, category, position);
  });
  for (let i = 1; i <= opts.issues; i++) sql.exec("INSERT INTO issues (id, project_id, number, title) VALUES (?, 'p1', ?, 't')", `i${i}`, i);
}

const statesInOrder = (sql: SqlStorage) =>
  sql.exec<{ name: string; category: string }>("SELECT name, category FROM workflow_states WHERE project_id = 'p1' ORDER BY position").toArray();

describe("migration 7: Review and Feedback", () => {
  it("migration 7 adds Review and Feedback between In Progress and Done", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      atVersion6(sql, { issues: 3 });
      expect(migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7))).toEqual({ from: 6, to: 7 });
      const states = statesInOrder(sql);
      expect(states.map((s) => s.name)).toEqual(["Backlog", "Todo", "In Progress", "Review", "Feedback", "Done", "Canceled"]);
      expect(states.filter((s) => s.name === "Review" || s.name === "Feedback").map((s) => s.category)).toEqual(["started", "started"]);
      expect(readVersion(sql)).toBe(7);
    });
  });

  it("migration 7 logs each new state", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      atVersion6(sql, { issues: 3 });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      const rows = sql
        .exec<{ entity: string; action: string; project_id: string; actor: string; data: string }>(
          "SELECT entity, action, project_id, actor, data FROM sync_log WHERE tx_id = 'migrate:7' ORDER BY sync_id",
        )
        .toArray();
      expect(rows).toHaveLength(2);
      expect(rows.map((r) => [r.entity, r.action, r.project_id])).toEqual([
        ["workflow_state", "insert", "p1"],
        ["workflow_state", "insert", "p1"],
      ]);
      expect(rows.map((r) => JSON.parse(r.data).name)).toEqual(["Review", "Feedback"]);
      expect(JSON.parse(rows[0]!.actor)).toEqual({ userId: "u-owner", via: null });
      // The logged row is the stored row.
      const stored = sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE name = 'Review'").one();
      expect(JSON.parse(rows[0]!.data)).toMatchObject({ id: stored.id, projectId: "p1", category: "started" });
    });
  });

  it("migration 7 skips a name the project already has", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      atVersion6(sql, { issues: 0, states: [...OLD_STATES.slice(0, 3), ["review", "started"], ...OLD_STATES.slice(3)] });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      expect(statesInOrder(sql).map((s) => s.name)).toEqual(["Backlog", "Todo", "In Progress", "review", "Feedback", "Done", "Canceled"]);
      expect(sql.exec("SELECT 1 FROM sync_log WHERE tx_id = 'migrate:7'").toArray()).toHaveLength(1);
    });
  });

  it("migration 7 gives each project only its own missing states, logged with its own project id", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      atVersion6(sql, { issues: 0 });
      sql.exec("INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES ('p2', 'SEC', 'Secret', 'private', 0, NULL)");
      const second: [string, string][] = [...OLD_STATES.slice(0, 3), ["Feedback", "started"], ...OLD_STATES.slice(3)];
      second.forEach(([name, category], position) => {
        sql.exec("INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, 'p2', ?, ?, ?)", `t${position}`, name, category, position);
      });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      const namesOf = (id: string) =>
        sql.exec<{ name: string }>("SELECT name FROM workflow_states WHERE project_id = ? ORDER BY position", id).toArray().map((r) => r.name);
      expect(namesOf("p1")).toEqual(["Backlog", "Todo", "In Progress", "Review", "Feedback", "Done", "Canceled"]);
      expect(namesOf("p2")).toEqual(["Backlog", "Todo", "In Progress", "Feedback", "Review", "Done", "Canceled"]);
      const rows = sql
        .exec<{ project_id: string; data: string }>("SELECT project_id, data FROM sync_log WHERE tx_id = 'migrate:7' ORDER BY sync_id")
        .toArray();
      expect(rows.map((r) => [r.project_id, JSON.parse(r.data).name]).sort()).toEqual([
        ["p1", "Feedback"],
        ["p1", "Review"],
        ["p2", "Review"],
      ]);
      for (const r of rows) expect(JSON.parse(r.data).projectId).toBe(r.project_id);
    });
  });

  it("migration 7 writes per project, not per issue", async () => {
    const written = async (issues: number) =>
      runInDurableObject(fresh(), async (_instance, state) => {
        const sql = state.storage.sql;
        atVersion6(sql, { issues });
        const count = () =>
          sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM workflow_states) + (SELECT count(*) FROM sync_log) AS n").one().n;
        const before = count();
        migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
        return count() - before;
      });
    expect(await written(3)).toBe(4);
    expect(await written(300)).toBe(4);
  });

  it("migration 7 never throws without an owner, a started state or a completed state", async () => {
    await runInDurableObject(fresh(), async (_instance, state) => {
      const sql = state.storage.sql;
      atVersion6(sql, { issues: 0, owner: false });
      expect(migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7))).toEqual({ from: 6, to: 7 });
      expect(statesInOrder(sql)).toHaveLength(5);

      atVersion6(sql, { issues: 0, states: [["Backlog", "backlog"], ["Done", "completed"]] });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      expect(statesInOrder(sql).map((s) => s.name)).toEqual(["Backlog", "Review", "Feedback", "Done"]);

      atVersion6(sql, { issues: 0, states: [["Todo", "unstarted"], ["In Progress", "started"]] });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      expect(statesInOrder(sql).map((s) => s.name)).toEqual(["Todo", "In Progress", "Review", "Feedback"]);

      atVersion6(sql, { issues: 0, states: [["Todo", "unstarted"], ["Done", "completed"]] });
      migrate(state.storage, WORKSPACE_MIGRATIONS.filter((m) => m.version <= 7));
      expect(statesInOrder(sql).map((s) => s.name)).toEqual(["Todo", "Review", "Feedback", "Done"]);
    });
  });

  it("a fresh workspace's first project has the seven default states", async () => {
    const stub = fresh();
    await stub.init({ workspaceId: "w-seven", owner: { userId: "u1", name: "U", image: null }, firstProject: { key: "ONE", name: "One" } });
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ name: string; category: string; position: number }>("SELECT name, category, position FROM workflow_states ORDER BY position")
        .toArray();
      expect(rows).toEqual(DEFAULT_WORKFLOW_STATES.map((s, position) => ({ ...s, position })));
    });
  });
});
