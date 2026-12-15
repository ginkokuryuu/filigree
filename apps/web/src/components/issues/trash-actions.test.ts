import type { Op } from "@filigree/sync";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { archiveIssue, deleteIssue, restoreIssue } from "./trash-actions";

vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(() => "t1"), { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }));

type Client = { mutate: (ops: Op[]) => string };
const client = (): Client & { sent: Op[][] } => {
  const sent: Op[][] = [];
  return { sent, mutate: (ops) => (sent.push(ops), `tx-${sent.length}`) };
};
/** The Undo action of the last toast. */
const undoOfLastToast = (): (() => void) => {
  const options = vi.mocked(toast).mock.lastCall?.[1] as { action: { label: string; onClick: () => void }; duration: number };
  expect(options.action.label).toBe("Undo");
  // `undoToast`: the window is its own (`undoTimer`, paused on hover and focus), so Sonner's never ends it.
  expect(options.duration).toBe(Infinity);
  return options.action.onClick;
};

beforeEach(() => vi.clearAllMocks());

describe("delete and archive with Undo (layout §6)", () => {
  it("undo after delete sends issue.restore", () => {
    const c = client();
    deleteIssue(c, { id: "i1" }, "WEB-7");
    // Sent at once: nothing waits out the toast, so a sign-out inside its window loses nothing.
    expect(c.sent).toEqual([[{ kind: "issue.delete", issueId: "i1" }]]);
    expect(toast).toHaveBeenCalledWith("Moved WEB-7 to Trash", expect.anything());
    undoOfLastToast()();
    expect(c.sent).toEqual([[{ kind: "issue.delete", issueId: "i1" }], [{ kind: "issue.restore", issueId: "i1" }]]);
  });

  it("undo after archive sends the archive op with archived: false", () => {
    const c = client();
    archiveIssue(c, { id: "i1" }, "WEB-7", true);
    expect(c.sent).toEqual([[{ kind: "issue.archive", issueId: "i1", archived: true }]]);
    undoOfLastToast()();
    expect(c.sent.at(-1)).toEqual([{ kind: "issue.archive", issueId: "i1", archived: false }]);
  });

  it("restore sends issue.restore, and a failure to send says so instead of a toast with Undo", () => {
    const c = client();
    expect(restoreIssue(c, { id: "i1" }, "WEB-7")).toBe(true);
    expect(c.sent).toEqual([[{ kind: "issue.restore", issueId: "i1" }]]);
    const failing: Client = {
      mutate: () => {
        throw new Error("issue i1 is not in the store");
      },
    };
    deleteIssue(failing, { id: "i1" }, "WEB-7");
    expect(toast).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("WEB-7 couldn't be moved to Trash"));
  });
});
