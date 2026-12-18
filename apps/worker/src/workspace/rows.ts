// The one mapping between the SQLite columns (snake_case, Task 1.5) and the domain entity fields
// (camelCase, Task 1.1), in both directions. Apply stores `sync_log.data` already mapped, so
// catch-up sends it as is; the snapshot (1.8) maps table rows with `rowToEntity`.
import type {
  Activity,
  Attachment,
  Comment,
  Issue,
  IssueLabel,
  Label,
  Member,
  Project,
  ProjectMember,
  SavedSearch,
  WorkflowState,
} from "@filigree/domain";
import type { EntityName } from "@filigree/sync";

export type EntityRows = {
  project: Project;
  issue: Issue;
  member: Member;
  workflow_state: WorkflowState;
  project_member: ProjectMember;
  label: Label;
  issue_label: IssueLabel;
  comment: Comment;
  activity: Activity;
  attachment: Attachment;
  saved_search: SavedSearch;
};

export type ColumnRow = Record<string, SqlStorageValue>;

export const ENTITY_TABLE = {
  project: "projects",
  issue: "issues",
  member: "members",
  workflow_state: "workflow_states",
  project_member: "project_members",
  label: "labels",
  issue_label: "issue_labels",
  comment: "comments",
  activity: "activity",
  attachment: "attachments",
  saved_search: "saved_searches",
} as const satisfies Record<EntityName, string>;

/** field -> column, for every field of every entity. */
export const ENTITY_COLUMNS: { readonly [E in EntityName]: { readonly [F in keyof EntityRows[E]]-?: string } } = {
  project: {
    id: "id",
    key: "key",
    name: "name",
    visibility: "visibility",
    createdAt: "created_at",
    archivedAt: "archived_at",
    color: "color",
    host: "host",
  },
  issue: {
    id: "id",
    projectId: "project_id",
    number: "number",
    title: "title",
    description: "description",
    stateId: "state_id",
    assigneeId: "assignee_id",
    creatorId: "creator_id",
    createdAt: "created_at",
    updatedAt: "updated_at",
    priority: "priority",
    sortOrder: "sort_order",
    deletedAt: "deleted_at",
    deletedBy: "deleted_by",
    archivedAt: "archived_at",
  },
  member: { userId: "user_id", role: "role", name: "name", image: "image", joinedAt: "joined_at" },
  workflow_state: { id: "id", projectId: "project_id", name: "name", category: "category", position: "position" },
  project_member: { projectId: "project_id", userId: "user_id" },
  label: { id: "id", name: "name", color: "color", archivedAt: "archived_at" },
  issue_label: { issueId: "issue_id", labelId: "label_id", projectId: "project_id" },
  comment: {
    id: "id",
    issueId: "issue_id",
    projectId: "project_id",
    authorId: "author_id",
    via: "via",
    body: "body",
    createdAt: "created_at",
    updatedAt: "updated_at",
  },
  activity: {
    id: "id",
    issueId: "issue_id",
    projectId: "project_id",
    actor: "actor",
    field: "field",
    fromValue: "from_value",
    toValue: "to_value",
    createdAt: "created_at",
  },
  attachment: {
    id: "id",
    issueId: "issue_id",
    projectId: "project_id",
    name: "name",
    contentType: "content_type",
    size: "size",
    uploaderId: "uploader_id",
    createdAt: "created_at",
    removedAt: "removed_at",
  },
  saved_search: { id: "id", ownerId: "owner_id", name: "name", query: "query", shared: "shared", createdAt: "created_at" },
};

/** Boolean fields, stored as INTEGER 0 or 1 (SQLite has no boolean). */
export const BOOLEAN_FIELDS: { readonly [E in EntityName]?: readonly string[] } = { saved_search: ["shared"] };

/** A full table row -> the domain entity. Throws on a missing column (schema drift). */
export function rowToEntity<E extends EntityName>(entity: E, row: ColumnRow): EntityRows[E] {
  const columns: Record<string, string> = ENTITY_COLUMNS[entity];
  const out: Record<string, unknown> = {};
  for (const [field, column] of Object.entries(columns)) {
    if (!(column in row)) throw new Error(`${entity} row has no column ${column}`);
    out[field] = row[column];
  }
  for (const field of BOOLEAN_FIELDS[entity] ?? []) out[field] = out[field] === 1;
  return out as unknown as EntityRows[E];
}

/** Some or all domain fields -> columns. Throws on a field the entity does not have. */
export function entityToRow<E extends EntityName>(entity: E, fields: Partial<EntityRows[E]>): ColumnRow {
  const columns: Record<string, string> = ENTITY_COLUMNS[entity];
  const out: ColumnRow = {};
  for (const [field, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    const column = Object.hasOwn(columns, field) ? columns[field] : undefined;
    if (column === undefined) throw new Error(`${entity} has no field ${field}`);
    out[column] = typeof value === "boolean" ? Number(value) : (value as SqlStorageValue);
  }
  return out;
}

/** `Change.entityId` (the identity rule next to `Change` in `@filigree/sync`). */
export function entityId<E extends EntityName>(entity: E, row: EntityRows[E]): string {
  switch (entity) {
    case "member":
      return (row as Member).userId;
    case "project_member": {
      const pm = row as ProjectMember;
      return `${pm.projectId}\u0000${pm.userId}`;
    }
    case "issue_label": {
      const link = row as IssueLabel;
      return `${link.issueId}\u0000${link.labelId}`;
    }
    case "activity": {
      const a = row as Activity;
      return `${a.issueId}\u0000${a.createdAt}\u0000${a.id}`;
    }
    default:
      return (row as Project | Issue | WorkflowState | Label | Comment | Attachment | SavedSearch).id;
  }
}

/** `Change.projectId`: the row's project, a project's own id, null for a member, a label or a saved search (workspace-wide). */
export function changeProjectId<E extends EntityName>(entity: E, row: EntityRows[E]): string | null {
  switch (entity) {
    case "member":
    case "label":
    case "saved_search":
      return null;
    case "project":
      return (row as Project).id;
    default:
      return (row as Issue | WorkflowState | ProjectMember | IssueLabel | Comment | Activity | Attachment).projectId;
  }
}
