import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { migrate, readVersion, type Migration } from "../src/workspace/migrate";
import { TABLE_PLACEMENT, WORKSPACE_MIGRATIONS } from "../src/workspace/schema";

const latest = WORKSPACE_MIGRATIONS.at(-1)!.version;
let n = 0;
const fresh = () => env.WORKSPACE.getByName(`migrate-test-${Date.now()}-${n++}`);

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
        ]),
      );
      expect(tableNames(sql)).not.toContain("sqlite_sequence");
      const indexes = sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'issues' AND name NOT LIKE 'sqlite_%'",
        )
        .toArray();
      expect(indexes).toHaveLength(3);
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
      const tables = tableNames(sql).filter((t) => !t.startsWith("sqlite_") && !t.startsWith("_cf_"));
      for (const t of tables) expect(TABLE_PLACEMENT, t).toHaveProperty(t);
      for (const [t, placement] of Object.entries(TABLE_PLACEMENT)) {
        if (placement !== "project") continue;
        const col = sql
          .exec<{ name: string; type: string; notnull: number }>(`PRAGMA table_info(${t})`)
          .toArray()
          .find((c) => c.name === "project_id");
        expect(col, `${t}.project_id`).toMatchObject({ type: "TEXT", notnull: 1 });
      }
    });
  });
});
