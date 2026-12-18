import {
  attachmentName,
  attachmentSize,
  attachmentType,
  commentBody,
  issueDescription,
  issuePriority,
  issueTitle,
  labelColor,
  labelName,
  projectColor,
  projectKey,
  projectName,
  projectVisibility,
  role,
  savedSearchName,
  savedSearchQuery,
} from "@filigree/domain";
import { z } from "zod";
import { PROTOCOL_VERSION, TX_MAX_BYTES } from "./constants";
import { OP_SCOPE, type ObjectName } from "./objects";

const id = z.string().min(1);
const syncId = z.number().int().nonnegative();

/**
 * An id the client chooses (transaction ids, the ids of the issues, labels and comments it creates): must be a UUID (the web client
 * makes UUIDv7). It becomes a row key, and so a snapshot cursor's `afterId`; unbounded, one long id
 * would push the cursor URL past the edge's limit and stop every snapshot that crosses its row.
 */
const clientId = z.uuid();

/**
 * A transaction id as the server echoes it (ack, reject, change). Not checked as a UUID: the object's
 * own changes carry non-client ids, such as `init:<workspaceId>`.
 */
export const txId = z.string().min(1);
export type TxId = z.infer<typeof txId>;
/** Strictly increasing per sync object. */
export type SyncId = z.infer<typeof syncId>;

/** `via` is the agent client name (Phase 3). */
export const actor = z.object({ userId: id, via: z.string().nullable() });
export type Actor = z.infer<typeof actor>;

const setsAField = (p: object): boolean => Object.values(p).some((v) => v !== undefined);

/** At least one field; `assigneeId` may be null (unassign). Unknown keys are rejected. */
export const issuePatch = z
  .strictObject({
    title: issueTitle.optional(),
    description: issueDescription.optional(),
    stateId: id.optional(),
    assigneeId: id.nullable().optional(),
    priority: issuePriority.optional(),
    // The board's manual order (Task 2.5). Finite only: JSON has no Infinity or NaN.
    sortOrder: z.number().finite().optional(),
  })
  .refine(setsAField, { message: "patch must set at least one field" });

/** At least one field. Unknown keys are rejected. */
export const labelPatch = z
  .strictObject({ name: labelName.optional(), color: labelColor.optional() })
  .refine(setsAField, { message: "patch must set at least one field" });

/** At least one field. Unknown keys are rejected. */
export const projectPatch = z
  .strictObject({
    key: projectKey.optional(),
    name: projectName.optional(),
    visibility: projectVisibility.optional(),
    color: projectColor.optional(),
  })
  .refine(setsAField, { message: "patch must set at least one field" });

/** At least one field. Unknown keys are rejected. */
export const savedSearchPatch = z
  .strictObject({ name: savedSearchName.optional(), query: savedSearchQuery.optional(), shared: z.boolean().optional() })
  .refine(setsAField, { message: "patch must set at least one field" });

/** Most user ids one `project.setMembers` names. */
export const PROJECT_MEMBERS_MAX = 1000;

export const op = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("issue.create"),
    issueId: clientId,
    projectId: id,
    title: issueTitle,
    description: issueDescription.optional(),
    stateId: id.optional(),
    assigneeId: id.nullable().optional(),
    priority: issuePriority.optional(),
  }),
  z.object({ kind: z.literal("issue.update"), issueId: id, patch: issuePatch }),
  // Adding a label the issue has, or removing one it does not have, is a no-op, not an error.
  z.object({ kind: z.literal("issue.addLabel"), issueId: id, labelId: id }),
  z.object({ kind: z.literal("issue.removeLabel"), issueId: id, labelId: id }),
  z.object({ kind: z.literal("comment.create"), commentId: clientId, issueId: id, body: commentBody }),
  // Only the author edits a comment.
  z.object({ kind: z.literal("comment.update"), commentId: id, body: commentBody }),
  z.object({ kind: z.literal("label.create"), labelId: clientId, name: labelName, color: labelColor }),
  z.object({ kind: z.literal("label.update"), labelId: id, patch: labelPatch }),
  // Only an owner grants or takes `owner`; the last owner keeps it.
  z.object({ kind: z.literal("member.setRole"), userId: id, role }),
  // Also deletes the user's `project_members` rows. Never a socket frame (`clientTransaction`): it runs
  // only through `DELETE /api/w/:id/members/:userId`, which deletes the D1 membership first.
  z.object({ kind: z.literal("member.remove"), userId: id }),
  // `color` defaults to the first key no active project shows (`defaultProjectColor`).
  z.object({
    kind: z.literal("project.create"),
    projectId: clientId,
    key: projectKey,
    name: projectName,
    visibility: projectVisibility,
    color: projectColor.optional(),
  }),
  z.object({ kind: z.literal("project.update"), projectId: id, patch: projectPatch }),
  // Replaces the project's whole member set; a set that changes nothing is a no-op.
  z.object({ kind: z.literal("project.setMembers"), projectId: id, userIds: z.array(id).max(PROJECT_MEMBERS_MAX) }),
  // Sets `read_at` on the caller's own notification `(createdAt, id)`; already read is a no-op. Logs no change.
  z.strictObject({ kind: z.literal("notification.markRead"), createdAt: z.number().int().nonnegative(), id: z.uuid() }),
  // Records an uploaded file on the issue (Task 2.3). Never a socket frame (`clientTransaction`): only the
  // upload route builds it, after the bytes are in R2 under `attachmentId`, with the sniffed type and the
  // counted size. Invalid on a deployment without R2.
  z.object({
    kind: z.literal("attachment.add"),
    attachmentId: clientId,
    issueId: id,
    name: attachmentName,
    contentType: attachmentType,
    size: attachmentSize,
  }),
  // Soft: sets `removedAt`. The uploader or a role that may edit the issue. The committing object deletes
  // the R2 object after the commit. Removing a removed attachment is a no-op.
  z.object({ kind: z.literal("attachment.remove"), attachmentId: id }),
  // Task 3.8. Soft: sets the issue's `deletedAt` and `deletedBy` (an ordinary update; the row stays, and the
  // Trash shows it). At most one per transaction: no op or transaction deletes more than one issue.
  z.object({ kind: z.literal("issue.delete"), issueId: id }),
  // Clears `deletedAt` and `deletedBy`; the issue keeps its key. Restoring a live issue is a no-op.
  z.object({ kind: z.literal("issue.restore"), issueId: id }),
  // `archived: true` sets `archivedAt`, `false` clears it (so Undo and unarchive need no other op).
  z.object({ kind: z.literal("issue.archive"), issueId: id, archived: z.boolean() }),
  z.object({ kind: z.literal("project.archive"), projectId: id, archived: z.boolean() }),
  z.object({ kind: z.literal("label.archive"), labelId: id, archived: z.boolean() }),
  // Task 3.7. Any member saves their own searches (a viewer too); only the owner updates or deletes one. Private
  // unless `shared`: the object sends a private search's changes to its owner only (hub.ts).
  z.object({ kind: z.literal("savedSearch.create"), savedSearchId: clientId, name: savedSearchName, query: savedSearchQuery, shared: z.boolean() }),
  z.object({ kind: z.literal("savedSearch.update"), savedSearchId: id, patch: savedSearchPatch }),
  // A hard delete of the caller's own row ("Deletes are soft" is about issues).
  z.object({ kind: z.literal("savedSearch.delete"), savedSearchId: id }),
  // Task 3.10 (decision 0004). Moves an issue to another project, alone in a workspace-scope transaction: it keeps its
  // id and takes a new number from the target's counter; `stateId` is a state of the target project. Its comments,
  // label links, attachments and activity move with it. A deleted issue cannot be moved, and one with more than
  // `ISSUE_MOVE_MAX_CHILDREN` children is refused (Task 4.3's Workflow path lifts the cap).
  z.object({ kind: z.literal("issue.move"), issueId: id, toProjectId: id, stateId: id }),
]);
export type Op = z.infer<typeof op>;

/** The op kinds a socket `tx` frame never carries (see `clientTransaction`). */
export const HTTP_ONLY_OPS: ReadonlySet<Op["kind"]> = new Set(["member.remove", "attachment.add"]);

/** 1-50 ops. `projectId` is the scope (null = workspace). The server applies at most `TX_MAX_OPS` (20) besides `sortOrder`-only updates. */
export const transaction = z
  .object({
    id: clientId,
    projectId: id.nullable(),
    ops: z.array(op).min(1).max(50),
  })
  .superRefine((tx, ctx) => {
    tx.ops.forEach((o, i) => {
      const scope = OP_SCOPE[o.kind];
      if (scope === "project" && tx.projectId === null) {
        ctx.addIssue({ code: "custom", path: ["ops", i], message: `${o.kind} needs a project transaction` });
      } else if (scope === "workspace" && tx.projectId !== null) {
        ctx.addIssue({ code: "custom", path: ["ops", i], message: `${o.kind} needs a workspace transaction` });
      }
      if (o.kind === "issue.create" && o.projectId !== tx.projectId) {
        ctx.addIssue({ code: "custom", path: ["ops", i, "projectId"], message: "projectId differs from transaction" });
      }
    });
  });
export type Transaction = z.infer<typeof transaction>;

/**
 * A transaction as a client may send it on the socket (and `SyncClient.mutate` builds): no
 * `HTTP_ONLY_OPS`. `member.remove` must delete the D1 membership before apply runs, which the socket's
 * synchronous commit path cannot do; `attachment.add` records bytes the upload route stored and counted,
 * so only that route may build it. The object's `submit` RPC still takes both.
 */
export const clientTransaction = transaction.superRefine((tx, ctx) => {
  tx.ops.forEach((o, i) => {
    if (HTTP_ONLY_OPS.has(o.kind)) {
      ctx.addIssue({ code: "custom", path: ["ops", i, "kind"], message: `${o.kind} is not accepted on the socket` });
    }
  });
});

export const entityName = z.enum([
  "project",
  "issue",
  "member",
  "workflow_state",
  "project_member",
  "label",
  "issue_label",
  "comment",
  "activity",
  "attachment",
  "saved_search",
]);
export type EntityName = z.infer<typeof entityName>;

/**
 * One field value of a change (Task 3.10): a JSON scalar. Every entity field is a string, a number, a boolean or
 * null, and a flat type lets Workers RPC carry `Change` typed (a recursive JSON type is too deep for its mapping).
 */
const jsonScalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export type JsonScalar = z.infer<typeof jsonScalar>;

/**
 * Entity identity (`entityId`, and the snapshot page key in 1.8): `id` for project, issue,
 * workflow_state, label, comment, attachment, saved_search; `userId` for member; `${projectId}\u0000${userId}` for
 * project_member; `${issueId}\u0000${labelId}` for issue_label; `${issueId}\u0000${createdAt}\u0000${id}`
 * for activity. `projectId` is the row's `project_id`; for a `project` change its own `id`; for
 * `member`, `label` and `saved_search` (workspace-wide), null. A `saved_search` change reaches only its owner
 * unless the search is shared (Task 3.7; the object filters fan-out, catch-up and the snapshot by it).
 *
 * `activity` is a snapshot-only entity: it is never logged, so no change carries it (decision 0003,
 * rule 9). `comment.create`, `issue.addLabel` and `issue.removeLabel` each log two changes: the
 * issue's `updatedAt` first, then the comment or the label link.
 */
export const change = z.object({
  syncId,
  txId,
  actor,
  entity: entityName,
  entityId: z.string(),
  projectId: id.nullable(),
  action: z.enum(["insert", "update", "delete"]),
  /**
   * Domain entity fields (camelCase). insert: full row; update: changed fields only; delete: `{}`. JSON scalars only:
   * it is stored as JSON (`sync_log.data`), and Workers RPC carries a JSON type where it drops `unknown` (Task 3.10).
   */
  data: z.record(z.string(), jsonScalar),
});
export type Change = z.infer<typeof change>;

export const clientMessage = z.discriminatedUnion("t", [
  // `v`: the client's protocol version; any other value is refused (see `isOutdatedHello`).
  z.object({ t: z.literal("hello"), v: z.literal(PROTOCOL_VERSION), object: id, lastSyncId: syncId }),
  z.object({ t: z.literal("pull"), after: syncId }),
  z.object({ t: z.literal("tx"), tx: clientTransaction }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

/**
 * `rate_limited` is the one temporary code. `internal`: the server failed unexpectedly while applying;
 * permanent, so the client rolls back instead of resending the same transaction forever.
 */
/**
 * What a notification is about (Task 2.4). When several apply to one recipient for one issue in one
 * transaction, the row takes the first in this order.
 */
export const NOTIFICATION_KINDS = ["mentioned", "assigned", "commented", "state_changed"] as const;
export const notificationKind = z.enum(NOTIFICATION_KINDS);
export type NotificationKind = z.infer<typeof notificationKind>;

/** A notification's key, `(createdAt, id)`: its primary key once the recipient is known. */
export const notificationKey = z.object({ createdAt: z.number().int().nonnegative(), id });
export type NotificationKey = z.infer<typeof notificationKey>;

/**
 * One of the signed-in user's notifications (Task 2.4): per-user rows, never in a snapshot or a change.
 * `actor` is who made the edit; the issue is shown from the local store.
 */
export const notification = notificationKey.extend({
  projectId: id,
  issueId: id,
  kind: notificationKind,
  actor,
  readAt: z.number().int().nonnegative().nullable(),
});
export type Notification = z.infer<typeof notification>;

/** `GET /api/w/:id/notifications?cursor=`: newest first, `NOTIFICATION_PAGE_SIZE` per page, and the unread count. */
export const notificationPage = z.object({
  items: z.array(notification),
  nextCursor: z.string().nullable(),
  unread: z.number().int().nonnegative(),
});
export type NotificationPage = z.infer<typeof notificationPage>;

export const rejectCode = z.enum(["forbidden", "invalid", "not_found", "conflict", "rate_limited", "moved", "internal"]);
export type RejectCode = z.infer<typeof rejectCode>;

export const serverMessage = z.discriminatedUnion("t", [
  // upTo: catch-up batches only (1.7)
  z.object({ t: z.literal("changes"), changes: z.array(change), more: z.boolean(), upTo: syncId.optional() }),
  z.object({
    t: z.literal("ack"),
    txId,
    syncId,
    created: z.array(z.object({ issueId: id, key: z.string().min(1) })).optional(),
    /** Project hosts whose mirror push is still pending retry (Task 4.3, decision 0004). */
    pendingHosts: z.array(id).optional(),
  }),
  z.object({ t: z.literal("reject"), txId, code: rejectCode, message: z.string() }),
  z.object({ t: z.literal("resnapshot") }),
  z.object({ t: z.literal("caught-up"), syncId }),
  // The full set of projects this socket can see in this object (1.7).
  z.object({ t: z.literal("visibility"), projectIds: z.array(id) }),
  // To the user's own sockets (Task 2.4): the unread count, with the rows a notifying edit just wrote
  // (`items`) or the keys a `notification.markRead` just set (`read`). Merged without a request.
  z.object({
    t: z.literal("notifications"),
    unread: z.number().int().nonnegative(),
    items: z.array(notification).optional(),
    read: z.array(notificationKey).optional(),
  }),
]);
export type ServerMessage = z.infer<typeof serverMessage>;
export type AckMessage = Extract<ServerMessage, { t: "ack" }>;
export type ChangesMessage = Extract<ServerMessage, { t: "changes" }>;

/** The 1.8 snapshot response; rows are domain entity shapes. */
export const snapshotPage = z.object({
  object: id.nullable(),
  syncId: syncId.nullable(),
  entities: z.array(z.object({ entity: entityName, rows: z.array(z.record(z.string(), z.unknown())) })),
  nextCursor: z.string().nullable(),
});
export type SnapshotPage = z.infer<typeof snapshotPage> & { object: ObjectName | null };

/** UTF-8 byte length of a string (the shared tsconfig has no TextEncoder in its libs). */
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4; // surrogate pair
      i++;
    } else n += 3;
  }
  return n;
}

const oversized = (raw: string): boolean => raw.length * 3 > TX_MAX_BYTES && utf8Length(raw) > TX_MAX_BYTES;

/**
 * A client frame, decoded once: the message, or why it failed with the JSON value it held (undefined when the
 * frame was not JSON or was over `TX_MAX_BYTES`, which is never parsed). `isOutdatedHello` and `rejectableTxId`
 * read a failed frame's `json`, so an invalid frame near the cap is parsed once, not again per question.
 */
export type ClientFrame = { ok: true; msg: ClientMessage } | { ok: false; error: unknown; json: unknown };

/** Never throws: a frame over TX_MAX_BYTES fails with a ZodError, non-JSON with the SyntaxError. */
export function decodeClientMessage(raw: string): ClientFrame {
  // UTF-8 length is at least the UTF-16 length, and at most 3x it.
  if (oversized(raw)) {
    const error = new z.ZodError([{ code: "custom", path: [], message: `frame exceeds ${TX_MAX_BYTES} bytes`, input: undefined }]);
    return { ok: false, error, json: undefined };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    return { ok: false, error, json: undefined };
  }
  const parsed = clientMessage.safeParse(json);
  return parsed.success ? { ok: true, msg: parsed.data } : { ok: false, error: parsed.error, json };
}

/** Throws ZodError on bad input and on a frame over TX_MAX_BYTES; SyntaxError on non-JSON. */
export function parseClientMessage(raw: string): ClientMessage {
  const frame = decodeClientMessage(raw);
  if (!frame.ok) throw frame.error;
  return frame.msg;
}

export function parseServerMessage(raw: string): ServerMessage {
  return serverMessage.parse(JSON.parse(raw));
}

/**
 * Whether a frame that failed `decodeClientMessage` is a `hello` from another protocol version (its `v`
 * missing or not `PROTOCOL_VERSION`), judged before its other fields, which that version may shape
 * differently. The object closes such a socket with `CLOSE_UPDATE_REQUIRED` instead of 1007.
 */
export function isOutdatedHello(frame: ClientFrame): boolean {
  if (frame.ok) return false;
  const msg = frame.json;
  if (typeof msg !== "object" || msg === null || (msg as { t?: unknown }).t !== "hello") return false;
  return (msg as { v?: unknown }).v !== PROTOCOL_VERSION;
}

/** Longest `tx.id` a `reject` echoes for a frame that failed the schema (a client's ids are 36-character UUIDs). */
const REJECTABLE_TX_ID_MAX_CHARS = 200;

/**
 * The `tx.id` of a frame that failed `decodeClientMessage` yet is JSON with `t: "tx"` and a string
 * `tx.id`: a transaction this version cannot accept, such as an op kind or field from another protocol
 * version (version skew). The object answers it `reject { code: "invalid" }`, so the client rolls that
 * edit back and keeps syncing. null for a frame that is not JSON, is not a `tx`, has no usable id or
 * is over `TX_MAX_BYTES`: those still close the socket with 1007.
 */
export function rejectableTxId(frame: ClientFrame): string | null {
  if (frame.ok) return null;
  const msg = frame.json;
  if (typeof msg !== "object" || msg === null || (msg as { t?: unknown }).t !== "tx") return null;
  const tx = (msg as { tx?: unknown }).tx;
  const txId = typeof tx === "object" && tx !== null ? (tx as { id?: unknown }).id : undefined;
  if (typeof txId !== "string" || txId === "" || txId.length > REJECTABLE_TX_ID_MAX_CHARS) return null;
  return txId;
}

/**
 * A validation failure as one line that names where the input failed, e.g. `tx.ops.0.kind: Invalid input`.
 * Anything that is not a ZodError reads `invalid`.
 */
export function describeZodError(error: unknown): string {
  const issue = error instanceof z.ZodError ? error.issues[0] : undefined;
  if (issue === undefined) return "invalid";
  const path = issue.path.map(String).join(".");
  return path === "" ? issue.message : `${path}: ${issue.message}`;
}
