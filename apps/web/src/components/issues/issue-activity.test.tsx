import type { Comment, Member } from "@filigree/domain";
import type { Op, Transaction } from "@filigree/sync";
import { observable, runInAction } from "mobx";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMe } from "@/lib/session";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { DeferredIssueActivity, IssueActivity } from "./issue-activity";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me: Member = { userId: "u1", role: "member", name: "Ana Ruiz", image: null, joinedAt: 1 };
const issue = { id: "i1", projectId: "p1", createdAt: 1, creatorId: "u1", deletedAt: null } as IssueView;

let host: HTMLDivElement;
let root: Root;
/** Each `mutate` call, with the `onReject` it was given. */
let sent: { ops: Op[]; onReject?: (tx: Transaction) => void }[];
let comments: ReturnType<typeof observable.array<Comment>>;

/** The runtime the last `render` made, to render again under it. */
let runtime: WorkspaceRuntime;

function render(content: ReactNode = <IssueActivity issue={issue} />): void {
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
  runtime = {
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
        {content}
      </WorkspaceRuntimeProvider>,
    ),
  );
}

/** Renders `content` again under the same runtime (as a React update, not a new mount). */
function rerender(content: ReactNode): void {
  act(() => root.render(<WorkspaceRuntimeProvider runtime={runtime}>{content}</WorkspaceRuntimeProvider>));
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

describe("the activity a frame after the page (perf-headroom round 2)", () => {
  /** The rAF callbacks requested, and the tasks (MessageChannel messages) posted, not yet run. */
  let frameCallbacks: FrameRequestCallback[] = [];
  let tasks: (() => void)[] = [];
  /** The browser paints a frame (its rAF callbacks, then its rendering), then runs the tasks queued after it. */
  const frame = () => {
    const callbacks = frameCallbacks;
    frameCallbacks = [];
    for (const cb of callbacks) cb(performance.now());
    const queued = tasks;
    tasks = [];
    act(() => {
      for (const task of queued) task();
    });
  };
  class FakeChannel {
    port1: { onmessage: (() => void) | null; close: () => void } = { onmessage: null, close: () => {} };
    port2 = { postMessage: () => tasks.push(() => this.port1.onmessage?.()) };
  }
  beforeEach(() => {
    frameCallbacks = [];
    tasks = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frameCallbacks.push(cb));
    vi.stubGlobal("MessageChannel", FakeChannel);
  });
  let cleanupScroll = () => {};
  afterEach(() => {
    vi.unstubAllGlobals();
    window.location.hash = "";
    cleanupScroll();
    cleanupScroll = () => {};
  });

  const section = () => host.querySelector("section h2");
  const otherIssue = { ...issue, id: "i2" } as IssueView;

  it("is not in the page's first commit, and appears in the frame after it", () => {
    render(<DeferredIssueActivity issue={issue} />);
    expect(section()).toBeNull();
    expect(field("Comment")).toBeNull();
    // The rAF of the frame that paints the page has run, but not the task after it: still not there.
    const callbacks = frameCallbacks;
    frameCallbacks = [];
    for (const cb of callbacks) cb(performance.now());
    expect(section()).toBeNull();
    // The first task after that frame: the activity and the comment box render.
    const queued = tasks;
    tasks = [];
    act(() => {
      for (const task of queued) task();
    });
    expect(section()?.textContent).toBe("Activity");
    expect(field("Comment")).not.toBeNull();
  });

  it("another issue starts again without activity, never showing the previous issue's", () => {
    render(<DeferredIssueActivity key={issue.id} issue={issue} />);
    frame();
    expect(section()).not.toBeNull();
    // Keyed by issue (as IssueDetail is): the next issue's first commit has no activity at all.
    rerender(<DeferredIssueActivity key={otherIssue.id} issue={otherIssue} />);
    expect(section()).toBeNull();
    frame();
    expect(section()).not.toBeNull();
  });

  it("brings a linked comment into view once the activity is on the page", () => {
    const comment: Comment = { id: "c9", issueId: "i1", projectId: "p1", authorId: "u1", via: null, body: "Here", createdAt: 2, updatedAt: 2 };
    window.location.hash = "#comment-c9";
    const scrolled: string[] = [];
    // jsdom has no scrollIntoView: one that records which element it was asked of.
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
    cleanupScroll = () => delete (Element.prototype as Partial<Element>).scrollIntoView;
    render(<DeferredIssueActivity issue={issue} />);
    act(() => runInAction(() => comments.push(comment)));
    expect(scrolled).toEqual([]);
    frame();
    expect(host.querySelector("#comment-c9")).not.toBeNull();
    expect(scrolled).toEqual(["comment-c9"]);
  });

  it("does nothing after it is gone (unmounted before the frame)", () => {
    const error = vi.spyOn(console, "error");
    render(<DeferredIssueActivity issue={issue} />);
    act(() => root.unmount());
    frame();
    expect(error).not.toHaveBeenCalled();
    root = createRoot(host);
  });
});
