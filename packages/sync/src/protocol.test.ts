import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  OP_SCOPE,
  ROWS_WRITTEN_BUDGET,
  TX_MAX_BYTES,
  parseClientMessage,
  parseServerMessage,
  projectObjectName,
  snapshotPage,
  workspaceObjectName,
  type ClientMessage,
  type Change,
  type ServerMessage,
  type SnapshotPage,
  type Transaction,
} from "./index";

const roundTrip = <T>(parse: (raw: string) => T, msg: unknown): T => parse(JSON.stringify(msg));

const create = {
  kind: "issue.create",
  issueId: "i1",
  projectId: "p1",
  title: "Hello",
} as const;
const tx = (over: Partial<Transaction> = {}): Transaction => ({
  id: "tx1",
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
    { t: "hello", object: "w1", lastSyncId: 0 },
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
      Array.from({ length: n }, (_, i) => ({ ...create, issueId: `i${i}` }));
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
    expect(Object.keys(OP_SCOPE).sort()).toEqual(["issue.create", "issue.update"]);
    expect(Object.keys(ROWS_WRITTEN_BUDGET).sort()).toEqual(["issue.create", "issue.update"]);
  });
});
