// Dev-only writes behind the dev-endpoint guard (routes/dev.ts): seed rows and members added
// directly. None of them logs `sync_log` changes (rule 9's dev seed exemption, Task 1.6).
import { ACTIVITY_FIELDS, isValidProjectKey, LABEL_COLORS, PRIORITIES, type Member, type Role } from "@filigree/domain";
import { z } from "zod";

const ROLES = ["owner", "admin", "member", "viewer"] as const satisfies readonly Role[];
export const role = z.enum(ROLES);

/** Dev row keys and ids: capped, since row keys end up in snapshot cursors (as the dev session caps user ids). */
const id = z.string().min(1).max(200);
const ms = z.number().int();

/**
 * The seed's row shapes (`tools/seed` `SeedData`, snake_case) for each table the dev seed accepts.
 * Keys outside a schema are stripped. `activity` holds JSON text as apply writes it (`Activity`).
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
    // Optional for rows written before Task 2.1 (e2e specs, older seed files).
    priority: z.literal(PRIORITIES).default(0),
    // Task 3.8; optional (live, not archived). The Trash timing spec (e2e/perf-trash.spec.ts) seeds deleted issues.
    deleted_at: ms.nullable().default(null),
    deleted_by: id.nullable().default(null),
    archived_at: ms.nullable().default(null),
  }),
  labels: z.object({ id, name: z.string().min(1).max(50), color: z.enum(LABEL_COLORS), archived_at: ms.nullable() }),
  issue_labels: z.object({ issue_id: id, label_id: id, project_id: id }),
  comments: z.object({
    id,
    issue_id: id,
    project_id: id,
    author_id: id,
    via: z.string().nullable().default(null),
    body: z.string().max(100_000),
    created_at: ms,
    updated_at: ms,
  }),
  activity: z.object({
    id,
    issue_id: id,
    project_id: id,
    actor: z.string().max(1000),
    field: z.enum(ACTIVITY_FIELDS),
    from_value: z.string().max(10_000).nullable(),
    to_value: z.string().max(10_000).nullable(),
    created_at: ms,
  }),
};
export type SeedTable = keyof typeof seedRowSchemas;
export const SEED_TABLES = Object.keys(seedRowSchemas) as [SeedTable, ...SeedTable[]];
export type SeedRow<T extends SeedTable> = z.infer<(typeof seedRowSchemas)[T]>;

/**
 * Most rows per `POST /api/dev/seed/rows` for every table but `issues` (decision 0002). 100 comments write 200
 * rows (the row and its index), 100 activity rows 100.
 */
export const SEED_ROWS_MAX = 100;

/**
 * Most `issues` rows per `POST /api/dev/seed/rows`. Since Task 3.4 each new issue also fires the FTS5 insert
 * trigger: 7 rows written per issue (the row, its `id` autoindex, `UNIQUE (project_id, number)`, 3 indexes, and
 * its FTS5 document). Measured as `devSeedRows` in the workers pool (`apps/worker/test/dev-seed.timing.ts`):
 * 100 issues took 14-28 ms (8th of 9: 21-28 ms), 50 issues 7-15 ms, 25 issues 4-6 ms (8th of 9: 5-6 ms);
 * without the trigger, 100 issues took 4-6 ms. So 25: 175 rows written per batch, within the 7 ms design line.
 */
export const SEED_ISSUE_ROWS_MAX = 25;

/** The row cap of one seed batch for `table`. */
export const seedRowsMax = (table: SeedTable): number => (table === "issues" ? SEED_ISSUE_ROWS_MAX : SEED_ROWS_MAX);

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
    sql: `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority,
            deleted_at, deleted_by, archived_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET project_id = excluded.project_id, number = excluded.number,
          title = excluded.title, description = excluded.description, state_id = excluded.state_id,
          assignee_id = excluded.assignee_id, creator_id = excluded.creator_id, created_at = excluded.created_at,
          updated_at = excluded.updated_at, priority = excluded.priority, deleted_at = excluded.deleted_at,
          deleted_by = excluded.deleted_by, archived_at = excluded.archived_at`,
    columns: [
      "id",
      "project_id",
      "number",
      "title",
      "description",
      "state_id",
      "assignee_id",
      "creator_id",
      "created_at",
      "updated_at",
      "priority",
      "deleted_at",
      "deleted_by",
      "archived_at",
    ],
  },
  labels: {
    sql: `INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET name = excluded.name, color = excluded.color, archived_at = excluded.archived_at`,
    columns: ["id", "name", "color", "archived_at"],
  },
  issue_labels: {
    sql: `INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES (?, ?, ?)
          ON CONFLICT (issue_id, label_id) DO UPDATE SET project_id = excluded.project_id`,
    columns: ["issue_id", "label_id", "project_id"],
  },
  comments: {
    sql: `INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (id) DO UPDATE SET issue_id = excluded.issue_id, project_id = excluded.project_id,
          author_id = excluded.author_id, via = excluded.via, body = excluded.body, created_at = excluded.created_at,
          updated_at = excluded.updated_at`,
    columns: ["id", "issue_id", "project_id", "author_id", "via", "body", "created_at", "updated_at"],
  },
  activity: {
    sql: `INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (issue_id, created_at, id) DO UPDATE SET project_id = excluded.project_id, actor = excluded.actor,
          field = excluded.field, from_value = excluded.from_value, to_value = excluded.to_value`,
    columns: ["id", "issue_id", "project_id", "actor", "field", "from_value", "to_value", "created_at"],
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

/**
 * Inserts a `members` row, or updates the role, name and image of an existing one (its `joined_at`
 * stays). The one member upsert: the dev member endpoint uses it unlogged, and an invite accept
 * (`WorkspaceObject.addMember`) for a new member, logged.
 */
export function upsertMember(sql: SqlStorage, m: Member): void {
  sql.exec(
    `INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, name = excluded.name, image = excluded.image`,
    m.userId,
    m.role,
    m.name,
    m.image,
    m.joinedAt,
  );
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
    upsertMember(sql, { userId: m.userId, role: m.role, name: m.name, image: m.image, joinedAt: Date.now() });
    for (const projectId of m.projectIds) {
      sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING", projectId, m.userId);
    }
    return true;
  });
}
