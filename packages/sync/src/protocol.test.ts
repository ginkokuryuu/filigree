import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { ATTACHMENT_MAX_BYTES, QUERY_MAX_LENGTH } from "@filigree/domain";
import {
  HTTP_ONLY_OPS,
  ISSUE_UPDATE_ALL_FIELDS_BUDGET,
  ISSUE_UPDATE_SORT_ORDER_BUDGET,
  NOTIFICATION_ROW_BUDGET,
  OP_SCOPE,
  OP_TAGS,
  PROJECT_MEMBER_DELETE_BUDGET,
  PROJECT_MEMBER_INSERT_BUDGET,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  TX_MAX_BYTES,
  TX_MAX_CREATES,
  TX_MAX_OPS,
  change as changeSchema,
  countsTowardTxMax,
  describeZodError,
  decodeClientMessage,
  isOutdatedHello,
  notificationPage,
  entityName,
  op,
  parseClientMessage,
  parseServerMessage,
  projectObjectName,
  rejectableTxId,
  snapshotPage,
  transaction,
  workspaceObjectName,
  type ClientMessage,
  type Change,
  type Op,
  type ServerMessage,
  type SnapshotPage,
  type Transaction,
} from "./index";

const roundTrip = <T>(parse: (raw: string) => T, msg: unknown): T => parse(JSON.stringify(msg));

/** A UUIDv7 as the web client makes them, and a family of distinct valid ones. */
const UUIDV7 = "01890a5d-ac96-774b-bcce-b302099a8057";
const uuid = (n: number) => `00000000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

const create = {
  kind: "issue.create",
  issueId: UUIDV7,
  projectId: "p1",
  title: "Hello",
} as const;
const tx = (over: Partial<Transaction> = {}): Transaction => ({
  id: uuid(1),
  projectId: "p1",
  ops: [create],
  ...over,
});

const change: Change = {
  syncId: 7,
  txId: "tx1",
  actor: { userId: "u1", via: null },
  entity: "issue",
  entityId: "i1",
  projectId: "p1",
  action: "update",
  data: { title: "x" },
};

describe("client messages", () => {
  const messages: ClientMessage[] = [
    { t: "hello", v: PROTOCOL_VERSION, object: "w1", lastSyncId: 0 },
    { t: "pull", after: 12 },
    { t: "tx", tx: tx() },
    {
      t: "tx",
      tx: tx({
        ops: [
          { ...create, description: "d", stateId: "s1", assigneeId: null },
          { kind: "issue.update", issueId: "i1", patch: { assigneeId: null } },
        ],
      }),
    },
  ];
  it.each(messages.map((m, i) => [i, m] as const))("round-trips variant %i", (_i, m) => {
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
  });

  it("rejects a frame over TX_MAX_BYTES", () => {
    const big = tx({ ops: [{ ...create, description: "a".repeat(TX_MAX_BYTES) }] });
    expect(() => parseClientMessage(JSON.stringify({ t: "tx", tx: big }))).toThrow(ZodError);
  });
  it("counts UTF-8 bytes, not characters", () => {
    // 300,000 three-byte characters = 900,000 bytes but only 300,000 UTF-16 units.
    const raw = JSON.stringify({ t: "tx", tx: tx({ ops: [{ ...create, description: "€".repeat(300_000) }] }) });
    expect(raw.length).toBeLessThan(TX_MAX_BYTES);
    expect(() => parseClientMessage(raw)).toThrow(ZodError);
  });
  it("rejects a tx with 0 ops", () => {
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: tx({ ops: [] }) })).toThrow(ZodError);
  });
  it("accepts 50 ops and rejects 51", () => {
    const ops = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ ...create, issueId: uuid(100 + i) }));
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: tx({ ops: ops(50) }) })).not.toThrow();
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: tx({ ops: ops(51) }) })).toThrow(ZodError);
  });
  it("rejects an issue.update with an empty patch", () => {
    const t = tx({ ops: [{ kind: "issue.update", issueId: "i1", patch: {} }] });
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t })).toThrow(ZodError);
  });
  it("rejects invalid patch fields and unknown patch keys", () => {
    for (const patch of [{ title: "  " }, { title: "a".repeat(256) }, { stateId: "" }, { creatorId: "u" }]) {
      const t = tx({ ops: [{ kind: "issue.update", issueId: "i1", patch }] });
      expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t })).toThrow(ZodError);
    }
  });
  it("a hello needs the current protocol version, and an outdated one is told apart", () => {
    const hello = { t: "hello", object: "w1", lastSyncId: 0 };
    for (const v of [undefined, PROTOCOL_VERSION - 1, PROTOCOL_VERSION + 1, String(PROTOCOL_VERSION)]) {
      const raw = JSON.stringify({ ...hello, v });
      expect(() => parseClientMessage(raw)).toThrow(ZodError);
      expect(isOutdatedHello(decodeClientMessage(raw))).toBe(true);
    }
    expect(isOutdatedHello(decodeClientMessage(JSON.stringify({ ...hello, v: PROTOCOL_VERSION })))).toBe(false);
    expect(isOutdatedHello(decodeClientMessage(JSON.stringify({ t: "pull", after: 1 })))).toBe(false);
    expect(isOutdatedHello(decodeClientMessage("not json"))).toBe(false);
  });
  it("rejects an unknown t", () => {
    expect(() => parseClientMessage(JSON.stringify({ t: "nope" }))).toThrow(ZodError);
  });
  it("rejects an issue.create whose projectId differs from tx.projectId", () => {
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: tx({ projectId: "p2" }) })).toThrow(ZodError);
  });
  it("rejects a project-scope op in a transaction with projectId null", () => {
    const t = tx({ projectId: null, ops: [{ kind: "issue.update", issueId: "i1", patch: { title: "x" } }] });
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t })).toThrow(ZodError);
  });
  it("accepts a UUIDv7 transaction id and issue id", () => {
    const t = tx({ id: UUIDV7, ops: [{ ...create, issueId: uuid(2) }] });
    expect(roundTrip(parseClientMessage, { t: "tx", tx: t })).toEqual({ t: "tx", tx: t });
  });
  it("rejects client-chosen ids that are not UUIDs", () => {
    // About 790 KB: the frame still fits TX_MAX_BYTES, so only the id check can refuse it.
    const huge = "a".repeat(790_000);
    const bad = [
      tx({ id: huge }),
      tx({ ops: [{ ...create, issueId: huge }] }),
      tx({ id: "tx1" }),
      tx({ ops: [{ ...create, issueId: "i1" }] }),
    ];
    for (const t of bad) {
      const raw = JSON.stringify({ t: "tx", tx: t });
      expect(raw.length).toBeLessThan(TX_MAX_BYTES);
      expect(() => parseClientMessage(raw)).toThrow(ZodError);
    }
  });
});

describe("server messages", () => {
  const messages: ServerMessage[] = [
    { t: "changes", changes: [change], more: false },
    { t: "changes", changes: [change], more: true, upTo: 99 },
    { t: "ack", txId: "tx1", syncId: 8 },
    { t: "ack", txId: "tx1", syncId: 8, created: [{ issueId: "i1", key: "WEB-1" }] },
    { t: "reject", txId: "tx1", code: "forbidden", message: "no" },
    { t: "resnapshot" },
    { t: "caught-up", syncId: 8 },
    { t: "visibility", projectIds: ["p1", "p2"] },
    { t: "visibility", projectIds: [] },
  ];
  it.each(messages.map((m, i) => [i, m] as const))("round-trips variant %i", (_i, m) => {
    expect(roundTrip(parseServerMessage, m)).toEqual(m);
  });
  it("rejects an unknown reject code", () => {
    expect(() => parseServerMessage(JSON.stringify({ t: "reject", txId: "x", code: "bogus", message: "" }))).toThrow(
      ZodError,
    );
  });
});

describe("snapshotPage", () => {
  const first: SnapshotPage = {
    object: "w1",
    syncId: 42,
    entities: [
      { entity: "project", rows: [{ id: "p1", key: "WEB" }] },
      { entity: "issue", rows: [] },
    ],
    nextCursor: "issue:i9",
  };
  const later: SnapshotPage = {
    object: null,
    syncId: null,
    entities: [{ entity: "issue", rows: [{ id: "i10" }] }],
    nextCursor: null,
  };
  it.each([
    ["first page", first],
    ["later page", later],
  ])("round-trips the %s", (_n, page) => {
    expect(snapshotPage.parse(JSON.parse(JSON.stringify(page)))).toEqual(page);
  });
});

describe("objects and budgets", () => {
  it("names objects", () => {
    expect(workspaceObjectName("w1")).toBe("w1");
    expect(projectObjectName("w1", "p1")).toBe("w1:p1");
  });
  it("scopes and budgets every op kind", () => {
    const kinds = op.options.map((o) => o.shape.kind.value).sort();
    expect(kinds).toEqual([
      "attachment.add",
      "attachment.remove",
      "comment.create",
      "comment.update",
      "issue.addLabel",
      "issue.archive",
      "issue.create",
      "issue.delete",
      "issue.move",
      "issue.removeLabel",
      "issue.restore",
      "issue.update",
      "label.archive",
      "label.create",
      "label.update",
      "member.remove",
      "member.setRole",
      "notification.markRead",
      "project.archive",
      "project.create",
      "project.setMembers",
      "project.update",
      "savedSearch.create",
      "savedSearch.delete",
      "savedSearch.update",
    ]);
    expect(Object.keys(OP_SCOPE).sort()).toEqual(kinds);
    expect(Object.keys(ROWS_WRITTEN_BUDGET).sort()).toEqual(kinds);
    expect(Object.entries(OP_SCOPE).filter(([, s]) => s === "workspace").map(([k]) => k).sort()).toEqual([
      "issue.move",
      "label.archive",
      "label.create",
      "label.update",
      "member.remove",
      "member.setRole",
      "notification.markRead",
      "project.archive",
      "project.create",
      "project.setMembers",
      "project.update",
      "savedSearch.create",
      "savedSearch.delete",
      "savedSearch.update",
    ]);
  });
  it("budgets are decision 0003's Task 2.1 column with its Task 3.4 FTS rows, plus the measured ops of Tasks 2.2, 2.3, 2.4, 3.8, 3.7 and 3.10", () => {
    expect(ROWS_WRITTEN_BUDGET).toEqual({
      "attachment.add": 4,
      "attachment.remove": 3,
      "issue.create": 10,
      "issue.update": 7,
      "issue.addLabel": 7,
      "issue.removeLabel": 7,
      "comment.create": 7,
      "comment.update": 3,
      "label.create": 4,
      "label.update": 3,
      "member.setRole": 3,
      "member.remove": 4, // Phase 3 final review: plus the removed_members tombstone
      "project.create": 27,
      "project.update": 4,
      "project.setMembers": 1,
      "notification.markRead": 2,
      "issue.delete": 6,
      "issue.restore": 5,
      "issue.archive": 6,
      "project.archive": 3,
      "label.archive": 3,
      "savedSearch.create": 3,
      "savedSearch.update": 4,
      "savedSearch.delete": 3,
      "issue.move": 9,
    });
    expect(ISSUE_UPDATE_ALL_FIELDS_BUDGET).toBe(13);
    expect(ISSUE_UPDATE_SORT_ORDER_BUDGET).toBe(3);
    expect(NOTIFICATION_ROW_BUDGET).toBe(1);
    expect([PROJECT_MEMBER_INSERT_BUDGET, PROJECT_MEMBER_DELETE_BUDGET]).toEqual([3, 2]);
  });
});

describe("Task 2.1 ops", () => {
  const labelId = uuid(50);
  const commentId = uuid(51);
  const projectOps: Op[] = [
    { kind: "issue.update", issueId: "i1", patch: { priority: 1 } },
    { kind: "issue.addLabel", issueId: "i1", labelId: "l1" },
    { kind: "issue.removeLabel", issueId: "i1", labelId: "l1" },
    { kind: "comment.create", commentId, issueId: "i1", body: "Looks good" },
    { kind: "comment.update", commentId: "c1", body: "Edited" },
    { ...create, priority: 4 },
  ];
  const workspaceOps: Op[] = [
    { kind: "label.create", labelId, name: "Bug", color: "red" },
    { kind: "label.update", labelId: "l1", patch: { name: "Defect" } },
    { kind: "label.update", labelId: "l1", patch: { color: "blue" } },
  ];

  it.each(projectOps.map((o) => [o.kind, o] as const))("round-trips %s in a project transaction", (_k, o) => {
    const m = { t: "tx", tx: tx({ ops: [o] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
  });
  it.each(workspaceOps.map((o, i) => [i, o] as const))("round-trips workspace op %i in a workspace transaction", (_i, o) => {
    const m = { t: "tx", tx: tx({ projectId: null, ops: [o] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
  });

  it("a workspace-scope op in a project-scope transaction is invalid", () => {
    for (const o of workspaceOps) {
      const t = tx({ ops: [o] });
      expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t })).toThrow(ZodError);
    }
    const mixed = tx({ projectId: null, ops: [workspaceOps[0]!, { kind: "issue.addLabel", issueId: "i1", labelId: "l1" }] });
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: mixed })).toThrow(ZodError);
  });

  it("rejects bad values", () => {
    const bad: unknown[] = [
      { kind: "issue.update", issueId: "i1", patch: { priority: 5 } },
      { kind: "comment.create", commentId, issueId: "i1", body: "  " },
      { kind: "comment.create", commentId, issueId: "i1", body: "a".repeat(100_001) },
      { kind: "comment.create", commentId: "c1", issueId: "i1", body: "x" },
      { kind: "comment.update", commentId: "c1", body: "" },
    ];
    for (const o of bad) expect(() => roundTrip(parseClientMessage, { t: "tx", tx: tx({ ops: [o as Op] }) }), JSON.stringify(o).slice(0, 80)).toThrow(ZodError);
    const badLabels: unknown[] = [
      { kind: "label.create", labelId, name: "a".repeat(51), color: "red" },
      { kind: "label.create", labelId, name: " ", color: "red" },
      { kind: "label.create", labelId, name: "Bug", color: "#ff0000" },
      { kind: "label.create", labelId: "l1", name: "Bug", color: "red" },
      { kind: "label.update", labelId: "l1", patch: {} },
      { kind: "label.update", labelId: "l1", patch: { archivedAt: 1 } },
    ];
    for (const o of badLabels) {
      const t = tx({ projectId: null, ops: [o as Op] });
      expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t }), JSON.stringify(o)).toThrow(ZodError);
    }
  });

  it("label changes and the new entities parse", () => {
    const changes: Change[] = [
      { ...change, entity: "label", entityId: "l1", projectId: null, action: "insert", data: { id: "l1", name: "Bug", color: "red", archivedAt: null } },
      { ...change, entity: "issue_label", entityId: "i1\u0000l1", action: "delete", data: {} },
      { ...change, entity: "comment", entityId: "c1", action: "update", data: { body: "x", updatedAt: 2 } },
    ];
    const m = { t: "changes", changes, more: false };
    expect(roundTrip(parseServerMessage, m)).toEqual(m);
  });
});

describe("version skew", () => {
  it("rejectableTxId finds the id of a JSON tx frame only", () => {
    const newer = JSON.stringify({ t: "tx", tx: { id: "tx-9", projectId: "p1", ops: [{ kind: "issue.teleport" }] } });
    expect(rejectableTxId(decodeClientMessage(newer))).toBe("tx-9");
    expect(rejectableTxId(decodeClientMessage("not json"))).toBeNull();
    expect(rejectableTxId(decodeClientMessage(JSON.stringify({ t: "tx", tx: { projectId: "p1" } })))).toBeNull();
    expect(rejectableTxId(decodeClientMessage(JSON.stringify({ t: "tx", tx: { id: 7 } })))).toBeNull();
    expect(rejectableTxId(decodeClientMessage(JSON.stringify({ t: "tx", tx: { id: "" } })))).toBeNull();
    expect(rejectableTxId(decodeClientMessage(JSON.stringify({ t: "tx", tx: { id: "a".repeat(201) } })))).toBeNull();
    expect(rejectableTxId(decodeClientMessage(JSON.stringify({ t: "pull", tx: { id: "tx-9" } })))).toBeNull();
    const oversized = JSON.stringify({ t: "tx", tx: { id: "tx-9", pad: "a".repeat(TX_MAX_BYTES) } });
    expect(rejectableTxId(decodeClientMessage(oversized))).toBeNull();
  });

  it("an invalid frame near the cap is JSON-parsed once, with its value returned beside the failure", () => {
    // About 790 KB: under TX_MAX_BYTES, so it is parsed, and it fails the schema (an op kind from a newer version).
    const raw = JSON.stringify({ t: "tx", tx: { id: "tx-9", projectId: "p1", ops: [{ kind: "issue.teleport", pad: "a".repeat(790_000) }] } });
    expect(raw.length).toBeLessThan(TX_MAX_BYTES);
    const parse = vi.spyOn(JSON, "parse");
    try {
      const frame = decodeClientMessage(raw);
      expect(frame.ok).toBe(false);
      expect(isOutdatedHello(frame)).toBe(false);
      expect(rejectableTxId(frame)).toBe("tx-9");
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  it("describeZodError names the path of the failure", () => {
    const raw = JSON.stringify({ t: "tx", tx: tx({ ops: [{ kind: "issue.update", issueId: "i1", patch: { priority: 9 } }] as never }) });
    let message = "";
    try {
      parseClientMessage(raw);
    } catch (e) {
      message = describeZodError(e as ZodError);
    }
    expect(message).toMatch(/^tx\.ops\.0\.patch\.priority: /);
  });
});

describe("Task 2.2 ops", () => {
  const projectId = uuid(60);
  const workspaceOps: Op[] = [
    { kind: "member.setRole", userId: "u2", role: "admin" },
    { kind: "member.setRole", userId: "u2", role: "owner" },
    { kind: "project.create", projectId, key: "API", name: "Backend", visibility: "private" },
    { kind: "project.create", projectId, key: "API", name: "Backend", visibility: "workspace", color: "teal" },
    { kind: "project.update", projectId: "p1", patch: { key: "APP", name: "App", visibility: "workspace", color: "rose" } },
    { kind: "project.update", projectId: "p1", patch: { visibility: "private" } },
    { kind: "project.setMembers", projectId: "p1", userIds: ["u1", "u2"] },
    { kind: "project.setMembers", projectId: "p1", userIds: [] },
  ];

  it.each(workspaceOps.map((o, i) => [i, o] as const))("round-trips workspace op %i on the socket", (_i, o) => {
    const m = { t: "tx", tx: tx({ projectId: null, ops: [o] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
  });

  it("every new kind is workspace scope", () => {
    for (const kind of ["member.setRole", "member.remove", "project.create", "project.update", "project.setMembers"] as const) {
      expect(OP_SCOPE[kind]).toBe("workspace");
    }
  });

  it("member.remove is a valid transaction but never a socket frame", () => {
    const remove = tx({ projectId: null, ops: [{ kind: "member.remove", userId: "u2" }] });
    expect(transaction.parse(remove)).toEqual(remove);
    const raw = JSON.stringify({ t: "tx", tx: remove });
    expect(() => parseClientMessage(raw)).toThrow(ZodError);
    // Answerable: the object rejects it `invalid` rather than closing the socket.
    expect(rejectableTxId(decodeClientMessage(raw))).toBe(remove.id);
    const mixed = tx({ projectId: null, ops: [workspaceOps[0]!, { kind: "member.remove", userId: "u2" }] });
    expect(() => parseClientMessage(JSON.stringify({ t: "tx", tx: mixed }))).toThrow(ZodError);
  });

  it("rejects bad values", () => {
    const bad: unknown[] = [
      { kind: "member.setRole", userId: "u2", role: "god" },
      { kind: "member.setRole", userId: "", role: "admin" },
      { kind: "project.create", projectId: "p1", key: "API", name: "Backend", visibility: "workspace" },
      { kind: "project.create", projectId, key: "api", name: "Backend", visibility: "workspace" },
      { kind: "project.create", projectId, key: "API", name: " ", visibility: "workspace" },
      { kind: "project.create", projectId, key: "API", name: "Backend", visibility: "secret" },
      { kind: "project.create", projectId, key: "API", name: "Backend", visibility: "workspace", color: "#123456" },
      { kind: "project.update", projectId: "p1", patch: {} },
      { kind: "project.update", projectId: "p1", patch: { archivedAt: 1 } },
      { kind: "project.update", projectId: "p1", patch: { key: "1AB" } },
      { kind: "project.setMembers", projectId: "p1", userIds: [""] },
      { kind: "project.setMembers", projectId: "p1", userIds: Array.from({ length: 1001 }, (_, i) => `u${i}`) },
    ];
    for (const o of bad) {
      const t = tx({ projectId: null, ops: [o as Op] });
      expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t }), JSON.stringify(o).slice(0, 80)).toThrow(ZodError);
    }
  });

  it("a project change carries its colour", () => {
    const c: Change = {
      ...change,
      entity: "project",
      entityId: "p1",
      projectId: "p1",
      action: "update",
      data: { color: "teal" },
    };
    expect(roundTrip(parseServerMessage, { t: "changes", changes: [c], more: false })).toEqual({ t: "changes", changes: [c], more: false });
  });
});

describe("Task 2.4 notifications", () => {
  const item = {
    id: uuid(70),
    projectId: "p1",
    issueId: "i1",
    kind: "assigned",
    actor: { userId: "u1", via: null },
    createdAt: 1_700_000_000_000,
    readAt: null,
  } as const;

  it("notification.markRead is a workspace op on the socket", () => {
    const m = { t: "tx", tx: tx({ projectId: null, ops: [{ kind: "notification.markRead", createdAt: 5, id: uuid(71) }] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
    expect(OP_SCOPE["notification.markRead"]).toBe("workspace");
    const scoped = tx({ projectId: "p1", ops: [{ kind: "notification.markRead", createdAt: 5, id: uuid(71) }] });
    expect(() => roundTrip(parseClientMessage, { t: "tx", tx: scoped })).toThrow(ZodError);
  });

  it("markRead rejects bad keys", () => {
    const bad: unknown[] = [
      { kind: "notification.markRead", createdAt: -1, id: uuid(71) },
      { kind: "notification.markRead", createdAt: 1.5, id: uuid(71) },
      { kind: "notification.markRead", createdAt: 5, id: "n1" },
      { kind: "notification.markRead", id: uuid(71) },
      { kind: "notification.markRead", createdAt: 5, id: uuid(71), userId: "u2" },
    ];
    for (const o of bad) {
      const t = tx({ projectId: null, ops: [o as Op] });
      expect(() => roundTrip(parseClientMessage, { t: "tx", tx: t }), JSON.stringify(o)).toThrow(ZodError);
    }
  });

  it("the notifications push round-trips with and without items and read keys", () => {
    const messages: ServerMessage[] = [
      { t: "notifications", unread: 0 },
      { t: "notifications", unread: 3, items: [item, { ...item, id: uuid(72), kind: "mentioned", readAt: 9 }] },
      { t: "notifications", unread: 2, read: [{ createdAt: 5, id: uuid(71) }] },
    ];
    for (const m of messages) expect(roundTrip(parseServerMessage, m)).toEqual(m);
  });

  it("a notification has one of four kinds and a count is never negative", () => {
    expect(() => parseServerMessage(JSON.stringify({ t: "notifications", unread: -1 }))).toThrow(ZodError);
    expect(() =>
      parseServerMessage(JSON.stringify({ t: "notifications", unread: 1, items: [{ ...item, kind: "liked" }] })),
    ).toThrow(ZodError);
    for (const kind of ["assigned", "state_changed", "commented", "mentioned"]) {
      expect(roundTrip(parseServerMessage, { t: "notifications", unread: 1, items: [{ ...item, kind }] })).toMatchObject({ t: "notifications" });
    }
  });

  it("the list page parses", () => {
    const page = { items: [item], nextCursor: "1700000000000:" + uuid(70), unread: 1 };
    expect(notificationPage.parse(JSON.parse(JSON.stringify(page)))).toEqual(page);
    expect(notificationPage.parse({ items: [], nextCursor: null, unread: 0 })).toEqual({ items: [], nextCursor: null, unread: 0 });
  });

});

describe("Task 2.3 ops", () => {
  const attachmentId = uuid(80);
  const add = {
    kind: "attachment.add",
    attachmentId,
    issueId: "i1",
    name: "screenshot.png",
    contentType: "image/png",
    size: 1234,
  } as const satisfies Op;
  const remove = { kind: "attachment.remove", attachmentId: "a1" } as const satisfies Op;

  it("both are project scope", () => {
    expect([OP_SCOPE["attachment.add"], OP_SCOPE["attachment.remove"]]).toEqual(["project", "project"]);
    expect(() => transaction.parse(tx({ projectId: null, ops: [remove] }))).toThrow(ZodError);
  });

  it("attachment.add is a valid transaction but never a socket frame: only the upload route builds it", () => {
    expect(HTTP_ONLY_OPS.has("attachment.add")).toBe(true);
    const t = tx({ ops: [add] });
    expect(transaction.parse(t)).toEqual(t);
    const raw = JSON.stringify({ t: "tx", tx: t });
    expect(() => parseClientMessage(raw)).toThrow(ZodError);
    // Answerable: the object rejects it `invalid` rather than closing the socket.
    expect(rejectableTxId(decodeClientMessage(raw))).toBe(t.id);
  });

  it("attachment.remove goes on the socket", () => {
    const m = { t: "tx", tx: tx({ ops: [remove] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
  });

  it("rejects bad values", () => {
    const bad: unknown[] = [
      { ...add, attachmentId: "a1" },
      { ...add, name: "" },
      { ...add, name: "a/b.png" },
      { ...add, name: "line\nbreak" },
      { ...add, contentType: "image/svg+xml" },
      { ...add, contentType: "text/html" },
      { ...add, size: -1 },
      { ...add, size: 1.5 },
      { ...add, size: ATTACHMENT_MAX_BYTES + 1 },
      { kind: "attachment.remove", attachmentId: "" },
    ];
    for (const o of bad) {
      expect(() => transaction.parse(tx({ ops: [o as Op] })), JSON.stringify(o).slice(0, 80)).toThrow(ZodError);
    }
    const largest = tx({ ops: [{ ...add, size: ATTACHMENT_MAX_BYTES }] });
    expect(transaction.parse(largest)).toEqual(largest);
  });

  it("an attachment change parses", () => {
    const c: Change = {
      ...change,
      entity: "attachment",
      entityId: attachmentId,
      action: "insert",
      data: { id: attachmentId, issueId: "i1", projectId: "p1", name: add.name, contentType: add.contentType, size: 1234, uploaderId: "u1", createdAt: 1, removedAt: null },
    };
    expect(roundTrip(parseServerMessage, { t: "changes", changes: [c], more: false })).toEqual({ t: "changes", changes: [c], more: false });
  });

  it("the protocol version moved on for the new entity and op kinds", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(5);
  });
});

describe("Task 2.5: sortOrder", () => {
  const update = (patch: unknown) => op.safeParse({ kind: "issue.update", issueId: "i1", patch });

  it("an issue patch takes a finite sortOrder, alone or with other fields", () => {
    for (const sortOrder of [0, -1.5, 1e-12, 123456.789]) expect(update({ sortOrder }).success, String(sortOrder)).toBe(true);
    expect(update({ sortOrder: 2, priority: 1 }).success).toBe(true);
  });

  it("refuses a sortOrder that is not a finite number", () => {
    for (const sortOrder of ["1", null, Infinity, NaN]) expect(update({ sortOrder }).success, String(sortOrder)).toBe(false);
  });

  it("the protocol version moved on for Issue.sortOrder", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(6);
  });
});

describe("TX_MAX_OPS", () => {
  it("is the bulk cap, 20, and every op but a sortOrder-only issue.update counts toward it", () => {
    expect(TX_MAX_OPS).toBe(20);
    expect(countsTowardTxMax({ kind: "issue.update", issueId: "i1", patch: { sortOrder: 1.5 } })).toBe(false);
    expect(countsTowardTxMax({ kind: "issue.update", issueId: "i1", patch: { sortOrder: 1.5, stateId: "s1" } })).toBe(true);
    expect(countsTowardTxMax({ kind: "issue.update", issueId: "i1", patch: { title: "t" } })).toBe(true);
    expect(countsTowardTxMax({ kind: "issue.addLabel", issueId: "i1", labelId: "l1" })).toBe(true);
  });
});

describe("Task 3.8: soft delete and archive", () => {
  const projectOps: Op[] = [
    { kind: "issue.delete", issueId: "i1" },
    { kind: "issue.restore", issueId: "i1" },
    { kind: "issue.archive", issueId: "i1", archived: true },
    { kind: "issue.archive", issueId: "i1", archived: false },
  ];
  const workspaceOps: Op[] = [
    { kind: "project.archive", projectId: "p1", archived: true },
    { kind: "label.archive", labelId: "l1", archived: false },
  ];

  it("round-trips the new ops on the socket, each in its scope", () => {
    for (const o of projectOps) {
      const m = { t: "tx", tx: tx({ ops: [o] }) };
      expect(roundTrip(parseClientMessage, m)).toEqual(m);
      expect(OP_SCOPE[o.kind]).toBe("project");
    }
    for (const o of workspaceOps) {
      const m = { t: "tx", tx: tx({ projectId: null, ops: [o] }) };
      expect(roundTrip(parseClientMessage, m)).toEqual(m);
      expect(OP_SCOPE[o.kind]).toBe("workspace");
    }
  });

  it("rejects bad values, and an issue.update never sets the deletion or archive fields", () => {
    const bad: unknown[] = [
      { kind: "issue.delete", issueId: "" },
      { kind: "issue.archive", issueId: "i1" },
      { kind: "issue.archive", issueId: "i1", archived: "yes" },
      { kind: "project.archive", projectId: "p1" },
      { kind: "label.archive", labelId: "l1", archived: 1 },
      { kind: "issue.update", issueId: "i1", patch: { deletedAt: 1 } },
      { kind: "issue.update", issueId: "i1", patch: { archivedAt: 1 } },
    ];
    for (const o of bad) expect(op.safeParse(o).success, JSON.stringify(o)).toBe(false);
  });

  it("every new kind has a rows-written budget, issue.delete 6", () => {
    for (const o of [...projectOps, ...workspaceOps]) expect(ROWS_WRITTEN_BUDGET[o.kind], o.kind).toBeGreaterThan(0);
    expect(ROWS_WRITTEN_BUDGET["issue.delete"]).toBe(6);
  });

  it("the protocol version moved on for the new op kinds and issue fields", () => {
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(7);
  });
});

describe("Task 3.7: saved searches", () => {
  const id = "0190c3b0-7f1e-7000-8000-000000000001";
  const ops: Op[] = [
    { kind: "savedSearch.create", savedSearchId: id, name: "My bugs", query: "assignee: me label: bug", shared: false },
    { kind: "savedSearch.update", savedSearchId: id, patch: { shared: true } },
    { kind: "savedSearch.update", savedSearchId: id, patch: { name: "Team bugs", query: "" } },
    { kind: "savedSearch.delete", savedSearchId: id },
  ];

  it("round-trips the saved-search ops on the socket, in workspace scope", () => {
    for (const o of ops) {
      const m = { t: "tx", tx: tx({ projectId: null, ops: [o] }) };
      expect(roundTrip(parseClientMessage, m)).toEqual(m);
      expect(OP_SCOPE[o.kind]).toBe("workspace");
    }
    expect(entityName.options).toContain("saved_search");
  });

  it("rejects bad values: the query is capped at QUERY_MAX_LENGTH, the name at 100, the patch is strict", () => {
    const create = (over: Record<string, unknown>) => op.safeParse({ kind: "savedSearch.create", savedSearchId: id, name: "n", query: "q", shared: false, ...over });
    expect(create({}).success).toBe(true);
    expect(create({ query: "x".repeat(QUERY_MAX_LENGTH) }).success).toBe(true);
    expect(create({ query: "x".repeat(QUERY_MAX_LENGTH + 1) }).success).toBe(false);
    expect(create({ name: "   " }).success).toBe(false);
    expect(create({ name: "x".repeat(101) }).success).toBe(false);
    expect(create({ savedSearchId: "not-a-uuid" }).success).toBe(false);
    expect(create({ shared: "yes" }).success).toBe(false);
    expect(op.safeParse({ kind: "savedSearch.update", savedSearchId: id, patch: {} }).success).toBe(false);
    expect(op.safeParse({ kind: "savedSearch.update", savedSearchId: id, patch: { ownerId: "u2" } }).success).toBe(false);
  });
});

describe("Task 3.10: issue.move and the op tags", () => {
  const move: Op = { kind: "issue.move", issueId: "i1", toProjectId: "p2", stateId: "s1" };

  it("round-trips issue.move in a workspace transaction, and refuses it in a project one", () => {
    const m = { t: "tx", tx: tx({ projectId: null, ops: [move] }) };
    expect(roundTrip(parseClientMessage, m)).toEqual(m);
    expect(transaction.safeParse(tx({ projectId: "p1", ops: [move] })).success).toBe(false);
    expect(op.safeParse({ ...move, stateId: undefined }).success).toBe(false);
  });

  it("tags every op kind; the delete scope covers the Trash and archive ops", () => {
    expect(Object.keys(OP_TAGS).sort()).toEqual(Object.keys(OP_SCOPE).sort());
    expect(
      Object.entries(OP_TAGS)
        .filter(([, t]) => t === "destructive")
        .map(([k]) => k)
        .sort(),
    ).toEqual(["attachment.remove", "issue.archive", "issue.delete", "issue.restore", "label.archive", "member.remove", "project.archive", "savedSearch.delete"]);
    expect(OP_TAGS["issue.move"]).toBe("write");
  });

  it("a change's data holds JSON scalars only", () => {
    expect(changeSchema.safeParse({ syncId: 1, txId: "t", actor: { userId: "u", via: null }, entity: "issue", entityId: "i", projectId: "p", action: "update", data: { title: "x", sortOrder: 1.5, archivedAt: null, shared: true } }).success).toBe(true);
    expect(changeSchema.safeParse({ syncId: 1, txId: "t", actor: { userId: "u", via: null }, entity: "issue", entityId: "i", projectId: "p", action: "update", data: { labels: ["a"] } }).success).toBe(false);
  });

  it("creates have their own per-transaction cap, within TX_MAX_OPS (fix round 1)", () => {
    expect(TX_MAX_CREATES).toBe(10);
    expect(TX_MAX_CREATES).toBeLessThanOrEqual(TX_MAX_OPS);
  });

  it("the protocol version moved on for issue.move and Task 4.3 split hosts", () => {
    expect(PROTOCOL_VERSION).toBe(10);
    expect(parseServerMessage(JSON.stringify({ t: "reject", txId: "x", code: "moved", message: "project moved" }))).toEqual({
      t: "reject",
      txId: "x",
      code: "moved",
      message: "project moved",
    });
    expect(parseServerMessage(JSON.stringify({ t: "ack", txId: "x", syncId: 1, created: [], pendingHosts: ["p:w:1"] }))).toEqual({
      t: "ack",
      txId: "x",
      syncId: 1,
      created: [],
      pendingHosts: ["p:w:1"],
    });
  });
});
