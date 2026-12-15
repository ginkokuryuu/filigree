import { describe, expect, it } from "vitest";
import { indexedBytes, indexedBytesRefusal, ISSUE_INDEXED_MAX_BYTES, TX_MAX_INDEXED_BYTES, TX_MAX_INDEXED_BYTES_SEVERAL, utf8Length, type IndexedDoc } from "./budgets";
import type { Op } from "./protocol";

const create = (issueId: string, title: string, description?: string): Op => ({
  kind: "issue.create",
  issueId,
  projectId: "p",
  title,
  ...(description === undefined ? {} : { description }),
});
const update = (issueId: string, patch: Extract<Op, { kind: "issue.update" }>["patch"]): Op => ({ kind: "issue.update", issueId, patch });
const none = (): IndexedDoc | null => null;

describe("utf8Length", () => {
  it("counts as TextEncoder does (a lone surrogate as U+FFFD, 3 bytes)", () => {
    const cases: [string, number][] = [["", 0], ["abc", 3], ["é", 2], ["日本", 6], ["𝄞x", 5], ["a\ud800b", 5], ["\udc00", 3]];
    for (const [s, n] of cases) expect(utf8Length(s), s).toBe(n);
  });
});

describe("indexedBytes", () => {
  it("counts a create's new document, and an update's old and new documents", () => {
    expect(indexedBytes([create("a", "ab", "cdé")], none)).toEqual({ total: 6, largest: 6 });
    const docs: Record<string, IndexedDoc> = { b: { title: 10, description: 100 } };
    // A title change re-indexes the whole document: old 110, new 3 + 100.
    expect(indexedBytes([update("b", { title: "new" })], (id) => docs[id] ?? null)).toEqual({ total: 213, largest: 103 });
    // Other fields index nothing; an unknown issue is left to apply.
    expect(indexedBytes([update("b", { priority: 1 }), update("zz", { title: "x" })], (id) => docs[id] ?? null)).toEqual({ total: 0, largest: 0 });
  });

  it("sees the transaction's own earlier ops", () => {
    let reads = 0;
    const doc = () => (reads++, null);
    expect(indexedBytes([create("a", "x", "1234"), update("a", { description: "12" })], doc)).toEqual({ total: 5 + 5 + 3, largest: 5 });
    expect(reads).toBe(0);
  });
});

describe("indexedBytesRefusal", () => {
  it("never says how long another issue's old text is (re-review: the check runs before visibility)", () => {
    const old: Record<string, IndexedDoc> = { b: { title: 1, description: 77_777 } };
    const message = indexedBytesRefusal([update("b", { title: "x" })], (id) => old[id] ?? null)!;
    expect(message).toMatch(/move it to the Trash or ask an admin/);
    expect(message).not.toMatch(/7777/);
  });

  it("one op may index TX_MAX_INDEXED_BYTES, several TX_MAX_INDEXED_BYTES_SEVERAL", () => {
    const half = "x".repeat(ISSUE_INDEXED_MAX_BYTES - 1);
    const big: Record<string, IndexedDoc> = { b: { title: 1, description: ISSUE_INDEXED_MAX_BYTES - 1 } };
    expect(indexedBytesRefusal([update("b", { description: half })], (id) => big[id] ?? null)).toBeNull();
    expect(indexedBytesRefusal([update("b", { description: `${half}x` })], (id) => big[id] ?? null)).toMatch(new RegExp(`at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes`));
    expect(TX_MAX_INDEXED_BYTES).toBe(2 * ISSUE_INDEXED_MAX_BYTES);

    const share = "y".repeat(TX_MAX_INDEXED_BYTES_SEVERAL / 2 - 1);
    expect(indexedBytesRefusal([create("a", "t", share), create("b", "t", share)], none)).toBeNull();
    expect(indexedBytesRefusal([create("a", "t", share), create("b", "tt", share)], none)).toMatch(new RegExp(`than the ${TX_MAX_INDEXED_BYTES_SEVERAL} bytes allowed in a transaction of several ops`));
    // Ops that index nothing never count, but they make the transaction one of several.
    expect(indexedBytesRefusal([create("a", "t", "z".repeat(TX_MAX_INDEXED_BYTES_SEVERAL + 1))], none)).toBeNull();
    expect(indexedBytesRefusal([create("a", "t", "z".repeat(TX_MAX_INDEXED_BYTES_SEVERAL)), { kind: "issue.addLabel", issueId: "a", labelId: "l" }], none)).not.toBeNull();
  });
});
