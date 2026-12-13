// Dev-only writes behind the dev-endpoint guard (routes/dev.ts): seed rows and members added
// directly. None of them logs `sync_log` changes (rule 9's dev seed exemption, Task 1.6).
import { isValidProjectKey, type Role } from "@filigree/domain";
import { z } from "zod";

const ROLES = ["owner", "admin", "member", "viewer"] as const satisfies readonly Role[];
export const role = z.enum(ROLES);

/** Dev row keys and ids: capped, since row keys end up in snapshot cursors (as the dev session caps user ids). */
const id = z.string().min(1).max(200);
const ms = z.number().int();

/**
 * The seed's row shapes (`tools/seed` `SeedData`, snake_case) for each table the dev seed accepts.
 * Keys outside a schema are stripped (so `issues.priority` is dropped until Task 2.1).
 */
export const seedRowSchemas = {
  members: z.object({ user_id: id, role, name: z.string(), image: z.string().nullable(), joined_at: ms }),
  projects: z.object({
    id,
    key: z.string().refine(isValidProjectKey, "invalid project key"),
    name: z.string(),
    visibility: z.enum(["workspace", "private"]),
    issue_counter: z.number().int().nonnegative(),
    created_at: ms,
    archived_at: ms.nullable(),
  }),
  workflow_states: z.object({
    id,
    project_id: id,
    name: z.string(),
    category: z.enum(["backlog", "unstarted", "started", "completed", "canceled"]),
    position: z.number(),
  }),
  issues: z.object({
    id,
    project_id: id,
    number: z.number().int().positive(),
    title: z.string(),
    description: z.string(),
    state_id: id,
    assignee_id: id.nullable(),
    creator_id: id,
    created_at: ms,
    updated_at: ms,
  }),
};
export type SeedTable = keyof typeof seedRowSchemas;
export const SEED_TABLES = Object.keys(seedRowSchemas) as [SeedTable, ...SeedTable[]];
export type SeedRow<T extends SeedTable> = z.infer<(typeof seedRowSchemas)[T]>;

/** Most rows per `POST /api/dev/seed/rows` (100 issues: at most 5 ms object CPU, 600 rows written; decision 0002). */
export const SEED_ROWS_MAX = 100;

/** One fixed upsert by primary key per table. Never built from a table name or row keys. */
const UPSERTS: { [T in SeedTable]: { sql: string; columns: readonly (keyof SeedRow<T>)[] } } = {
  members: {
    sql: `INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, name = excluded.name, image = excluded.image,
          joined_at = excluded.joined_at`,
    columns: ["user_id", "role", "name", "image", "joined_at"],
  },
  projects: {
    sql: `INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET key = excluded.key, name = excluded.name, visibility = excluded.visibility,
          created_at = excluded.created_at, archived_at = excluded.archived_at`,
    columns: ["id", "key", "name", "visibility", "created_at", "archived_at"],
  },
  workflow_states: {
    sql: `INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, name = excluded.name,
          category = excluded.category, position = excluded.position`,
    columns: ["id", "project_id", "name", "category", "position"],
  },
  issues: {
    sql: `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, number = excluded.number,
          title = excluded.title, description = excluded.description, state_id = excluded.state_id,
          assignee_id = excluded.assignee_id, creator_id = excluded.creator_id, created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
    columns: ["id", "project_id", "number", "title", "description", "state_id", "assignee_id", "creator_id", "created_at", "updated_at"],
  },
};

/** The seed's `issue_counter` lives in the project's `counters` row (rule 8). */
const UPSERT_COUNTER = `INSERT INTO counters (project_id, issue_counter) VALUES (?, ?)
  ON CONFLICT (project_id) DO UPDATE SET issue_counter = excluded.issue_counter`;

/** Upserts validated seed rows in one transaction. */
export function upsertSeedRows<T extends SeedTable>(storage: DurableObjectStorage, table: T, rows: readonly SeedRow<T>[]): void {
  const { sql, columns } = UPSERTS[table] as { sql: string; columns: readonly string[] };
  storage.transactionSync(() => {
    for (const row of rows) {
      const values = row as Record<string, SqlStorageValue>;
      storage.sql.exec(sql, ...columns.map((c) => values[c]));
      if (table === "projects") {
        const project = row as SeedRow<"projects">;
        storage.sql.exec(UPSERT_COUNTER, project.id, project.issue_counter);
      }
    }
  });
}

export type DevMember = { userId: string; role: Role; name: string; image: string | null; projectIds: readonly string[] };

/**
 * Upserts the `members` row and adds a `project_members` row per project, in one transaction.
 * Returns false, writing nothing, when a project does not exist.
 */
export function upsertDevMember(storage: DurableObjectStorage, m: DevMember): boolean {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    for (const projectId of m.projectIds) {
      if (sql.exec("SELECT 1 FROM projects WHERE id = ?", projectId).toArray().length === 0) return false;
    }
    sql.exec(
      `INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, name = excluded.name, image = excluded.image`,
      m.userId,
      m.role,
      m.name,
      m.image,
      Date.now(),
    );
    for (const projectId of m.projectIds) {
      sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", projectId, m.userId);
    }
    return true;
  });
}
