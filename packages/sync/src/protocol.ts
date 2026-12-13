import { issueDescription, issueTitle } from "@filigree/domain";
import { z } from "zod";
import { PROTOCOL_VERSION, TX_MAX_BYTES } from "./constants";
import { OP_SCOPE, type ObjectName } from "./objects";

const id = z.string().min(1);
const syncId = z.number().int().nonnegative();

/**
 * An id the client chooses (transaction ids, `issue.create.issueId`): must be a UUID (the web client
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

/** At least one field; `assigneeId` may be null (unassign). Unknown keys are rejected. */
export const issuePatch = z
  .strictObject({
    title: issueTitle.optional(),
    description: issueDescription.optional(),
    stateId: id.optional(),
    assigneeId: id.nullable().optional(),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), {
    message: "patch must set at least one field",
  });

export const op = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("issue.create"),
    issueId: clientId,
    projectId: id,
    title: issueTitle,
    description: issueDescription.optional(),
    stateId: id.optional(),
    assigneeId: id.nullable().optional(),
  }),
  z.object({ kind: z.literal("issue.update"), issueId: id, patch: issuePatch }),
]);
export type Op = z.infer<typeof op>;

/** 1-50 ops. `projectId` is the scope (null = workspace). */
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

export const entityName = z.enum(["project", "issue", "member", "workflow_state", "project_member"]);
export type EntityName = z.infer<typeof entityName>;

/**
 * Entity identity (`entityId`, and the snapshot page key in 1.8): `id` for project, issue,
 * workflow_state; `userId` for member; `${projectId}\u0000${userId}` for project_member.
 * `projectId` is the row's `project_id`; for a `project` change its own `id`; for `member`, null.
 */
export const change = z.object({
  syncId,
  txId,
  actor,
  entity: entityName,
  entityId: z.string(),
  projectId: id.nullable(),
  action: z.enum(["insert", "update", "delete"]),
  /** Domain entity fields (camelCase). insert: full row; update: changed fields only. */
  data: z.record(z.string(), z.unknown()),
});
export type Change = z.infer<typeof change>;

export const clientMessage = z.discriminatedUnion("t", [
  // `v`: the client's protocol version; any other value is refused (see `isOutdatedHello`).
  z.object({ t: z.literal("hello"), v: z.literal(PROTOCOL_VERSION), object: id, lastSyncId: syncId }),
  z.object({ t: z.literal("pull"), after: syncId }),
  z.object({ t: z.literal("tx"), tx: transaction }),
]);
export type ClientMessage = z.infer<typeof clientMessage>;

/**
 * `rate_limited` is the one temporary code. `internal`: the server failed unexpectedly while applying;
 * permanent, so the client rolls back instead of resending the same transaction forever.
 */
export const rejectCode = z.enum(["forbidden", "invalid", "not_found", "conflict", "rate_limited", "internal"]);
export type RejectCode = z.infer<typeof rejectCode>;

export const serverMessage = z.discriminatedUnion("t", [
  // upTo: catch-up batches only (1.7)
  z.object({ t: z.literal("changes"), changes: z.array(change), more: z.boolean(), upTo: syncId.optional() }),
  z.object({
    t: z.literal("ack"),
    txId,
    syncId,
    created: z.array(z.object({ issueId: id, key: z.string().min(1) })).optional(),
  }),
  z.object({ t: z.literal("reject"), txId, code: rejectCode, message: z.string() }),
  z.object({ t: z.literal("resnapshot") }),
  z.object({ t: z.literal("caught-up"), syncId }),
  // The full set of projects this socket can see in this object (1.7).
  z.object({ t: z.literal("visibility"), projectIds: z.array(id) }),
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

/** Throws ZodError on bad input and on a frame over TX_MAX_BYTES; SyntaxError on non-JSON. */
export function parseClientMessage(raw: string): ClientMessage {
  // UTF-8 length is at least the UTF-16 length, and at most 3x it.
  if (raw.length * 3 > TX_MAX_BYTES && utf8Length(raw) > TX_MAX_BYTES) {
    throw new z.ZodError([
      { code: "custom", path: [], message: `frame exceeds ${TX_MAX_BYTES} bytes`, input: undefined },
    ]);
  }
  return clientMessage.parse(JSON.parse(raw));
}

export function parseServerMessage(raw: string): ServerMessage {
  return serverMessage.parse(JSON.parse(raw));
}

/** Longest frame `isOutdatedHello` looks at: a hello is about 100 bytes, so it never re-parses a big frame. */
const HELLO_MAX_CHARS = 4096;

/**
 * Whether a frame that failed `parseClientMessage` is a `hello` from another protocol version (its `v`
 * missing or not `PROTOCOL_VERSION`), judged before its other fields, which that version may shape
 * differently. The object closes such a socket with `CLOSE_UPDATE_REQUIRED` instead of 1007.
 */
export function isOutdatedHello(raw: string): boolean {
  if (raw.length > HELLO_MAX_CHARS) return false;
  try {
    const msg: unknown = JSON.parse(raw);
    if (typeof msg !== "object" || msg === null || (msg as { t?: unknown }).t !== "hello") return false;
    return (msg as { v?: unknown }).v !== PROTOCOL_VERSION;
  } catch {
    return false;
  }
}
