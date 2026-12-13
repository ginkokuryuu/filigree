import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  ISSUE_UPDATE_ALL_FIELDS_BUDGET,
  OP_SCOPE,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  TX_MAX_BYTES,
  describeZodError,
  isOutdatedHello,
  op,
  parseClientMessage,
  parseServerMessage,
  projectObjectName,
  rejectableTxId,
  snapshotPage,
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
      expect(isOutdatedHello(raw)).toBe(true);
    }
    expect(isOutdatedHello(JSON.stringify({ ...hello, v: PROTOCOL_VERSION }))).toBe(false);
    expect(isOutdatedHello(JSON.stringify({ t: "pull", after: 1 }))).toBe(false);
    expect(isOutdatedHello("not json")).toBe(false);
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
    expect(() => parseServerMessage(JSON.stringify({ t: "reject", txId: "x", code: "moved", message: "" }))).toThrow(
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
      "comment.create",
      "comment.update",
      "issue.addLabel",
      "issue.create",
      "issue.removeLabel",
      "issue.update",
      "label.create",
      "label.update",
    ]);
    expect(Object.keys(OP_SCOPE).sort()).toEqual(kinds);
    expect(Object.keys(ROWS_WRITTEN_BUDGET).sort()).toEqual(kinds);
    expect(Object.entries(OP_SCOPE).filter(([, s]) => s === "workspace").map(([k]) => k).sort()).toEqual([
      "label.create",
      "label.update",
    ]);
  });
  it("budgets are decision 0003's Task 2.1 column", () => {
    expect(ROWS_WRITTEN_BUDGET).toEqual({
      "issue.create": 9,
      "issue.update": 7,
      "issue.addLabel": 7,
      "issue.removeLabel": 7,
      "comment.create": 7,
      "comment.update": 3,
      "label.create": 4,
      "label.update": 3,
    });
    expect(ISSUE_UPDATE_ALL_FIELDS_BUDGET).toBe(11);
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
    expect(rejectableTxId(newer)).toBe("tx-9");
    expect(rejectableTxId("not json")).toBeNull();
    expect(rejectableTxId(JSON.stringify({ t: "tx", tx: { projectId: "p1" } }))).toBeNull();
    expect(rejectableTxId(JSON.stringify({ t: "tx", tx: { id: 7 } }))).toBeNull();
    expect(rejectableTxId(JSON.stringify({ t: "tx", tx: { id: "" } }))).toBeNull();
    expect(rejectableTxId(JSON.stringify({ t: "tx", tx: { id: "a".repeat(201) } }))).toBeNull();
    expect(rejectableTxId(JSON.stringify({ t: "pull", tx: { id: "tx-9" } }))).toBeNull();
    const oversized = JSON.stringify({ t: "tx", tx: { id: "tx-9", pad: "a".repeat(TX_MAX_BYTES) } });
    expect(rejectableTxId(oversized)).toBeNull();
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
