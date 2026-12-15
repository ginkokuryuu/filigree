import type { Comment, Member } from "@filigree/domain";
import type { Op, Transaction } from "@filigree/sync";
import { observable, runInAction } from "mobx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMe } from "@/lib/session";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { IssueActivity } from "./issue-activity";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me: Member = { userId: "u1", role: "member", name: "Ana Ruiz", image: null, joinedAt: 1 };
const issue = { id: "i1", projectId: "p1", createdAt: 1, creatorId: "u1", deletedAt: null } as IssueView;

let host: HTMLDivElement;
let root: Root;
/** Each `mutate` call, with the `onReject` it was given. */
let sent: { ops: Op[]; onReject?: (tx: Transaction) => void }[];
let comments: ReturnType<typeof observable.array<Comment>>;

function render(): void {
  setMe({
    user: { id: me.userId, name: me.name, email: "ana@example.com", image: null },
    workspaces: [{ id: "w1", name: "Team", slug: "team" }],
    features: { attachments: false },
  });
  sent = [];
  comments = observable.array<Comment>([], { deep: false });
  const store = {
    activityOf: () => [],
    commentsOf: () => comments.slice(),
    commentPending: () => false,
    members: new Map([[me.userId, me]]),
    projects: new Map(),
    projectMembers: new Map(),
  };
  const runtime = {
    workspace: { id: "w1", name: "Team", slug: "team" },
    user: { id: me.userId, name: me.name, email: "ana@example.com", image: null },
    store,
    client: {
      mutate: vi.fn((ops: Op[], options: { onReject?: (tx: Transaction) => void } = {}) => {
        sent.push({ ops, ...options });
        return `tx-${sent.length}`;
      }),
    },
  } as unknown as WorkspaceRuntime;
  act(() =>
    root.render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <IssueActivity issue={issue} />
      </WorkspaceRuntimeProvider>,
    ),
  );
}

/** Types `text` into a textarea as a user would (React tracks the value through the native setter). */
function type(field: HTMLTextAreaElement, text: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  act(() => {
    setter.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const button = (name: string) => [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === name)!;
const field = (name: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${name}"]`)!;
const reject = (i: number) => act(() => sent[i]!.onReject!({ id: `tx-${i + 1}`, projectId: "p1", ops: sent[i]!.ops } as Transaction));

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

describe("issue activity", () => {
  it("a permanently rejected comment restores its text", () => {
    render();
    type(field("Comment"), "Ship it on Friday");
    act(() => button("Comment").click());
    expect(sent).toHaveLength(1);
    expect(sent[0]!.ops[0]).toMatchObject({ kind: "comment.create", body: "Ship it on Friday" });
    expect(field("Comment").value).toBe("");

    reject(0);
    expect(field("Comment").value).toBe("Ship it on Friday");

    // Text typed since then is kept, after the refused text.
    act(() => button("Comment").click());
    type(field("Comment"), "A second thought");
    reject(1);
    expect(field("Comment").value).toBe("Ship it on Friday\n\nA second thought");
  });

  it("a permanently rejected comment edit opens the editor again with the edit", () => {
    render();
    const comment: Comment = { id: "c1", issueId: "i1", projectId: "p1", authorId: "u1", via: null, body: "First", createdAt: 2, updatedAt: 2 };
    act(() => runInAction(() => comments.push(comment)));
    // Open the comment's menu, then Edit.
    act(() => {
      const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Comment actions"]');
      trigger?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
    });
    const edit = [...document.querySelectorAll('[role="menuitem"]')].find((m) => m.textContent?.includes("Edit"));
    if (edit === undefined) return expect.fail("no Edit menu item");
    act(() => (edit as HTMLElement).click());
    type(field("Edit comment"), "Second");
    act(() => button("Save").click());
    expect(field("Edit comment")).toBeNull();
    reject(0);
    expect(field("Edit comment").value).toBe("Second");
  });
});
