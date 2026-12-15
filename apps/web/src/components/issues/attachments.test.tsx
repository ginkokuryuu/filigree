import "fake-indexeddb/auto";
import type { Attachment, Member } from "@filigree/domain";
import { observable, runInAction, type IObservableArray, type ObservableSet } from "mobx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMe } from "@/lib/session";
import { signOut, WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { AttachmentDropZone, IssueAttachments, REMOVE_UNDO_MS } from "./attachments";

/** The "Attachment removed · Undo" toasts shown, with their Undo. */
const undoToasts: { message: string; undo: () => void }[] = [];
vi.mock("sonner", async (importOriginal) => {
  const real = await importOriginal<typeof import("sonner")>();
  const shown = Object.assign(
    (message: string, opts?: { action?: { onClick: () => void } }) => {
      if (opts?.action) undoToasts.push({ message, undo: () => opts.action!.onClick() });
      return undoToasts.length;
    },
    real.toast,
  );
  return { ...real, toast: shown };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me: Member = { userId: "u1", role: "member", name: "Ana Ruiz", image: null, joinedAt: 1 };
const issue = { id: "i1", projectId: "p1" } as IssueView;
const file = (over: Partial<Attachment> & Pick<Attachment, "id" | "name" | "contentType">): Attachment => ({
  issueId: "i1",
  projectId: "p1",
  size: 2048,
  uploaderId: "u1",
  createdAt: 1,
  removedAt: null,
  ...over,
});

let host: HTMLDivElement;
let root: Root;
let mutate: ReturnType<typeof vi.fn>;

function session(attachments: boolean): void {
  setMe({
    user: { id: me.userId, name: me.name, email: "ana@example.com", image: null },
    workspaces: [{ id: "w1", name: "Team", slug: "team" }],
    features: { attachments },
  });
}

/** The store's attachments of the issue, and the ids it holds (shown or removed); observable, as the store's are. */
let shown: IObservableArray<Attachment>;
let known: ObservableSet<string>;

function render(rows: Attachment[] = [], role: Member["role"] = "member"): void {
  mutate = vi.fn(() => "tx-1");
  shown = observable.array(rows, { deep: false });
  known = observable.set(rows.map((a) => a.id));
  const store = {
    attachmentsOf: () => shown.slice(),
    attachmentKnown: (id: string) => known.has(id),
    members: new Map([[me.userId, { ...me, role }]]),
  };
  const runtime = {
    workspace: { id: "w1", name: "Team", slug: "team" },
    user: { id: me.userId, name: me.name, email: "ana@example.com", image: null },
    store,
    client: { mutate },
  } as unknown as WorkspaceRuntime;
  act(() =>
    root.render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <AttachmentDropZone issue={issue}>
          <p>Description</p>
          <IssueAttachments issue={issue} />
        </AttachmentDropZone>
      </WorkspaceRuntimeProvider>,
    ),
  );
}

/** Dispatches a paste of `files` (and `types`) on `target`, the drop zone's content by default. Returns whether it was taken. */
function paste(files: File[], types = ["Files"], target: Element = host.querySelector("p")!): boolean {
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", { value: { files, types } });
  act(() => void target.dispatchEvent(event));
  return event.defaultPrevented;
}

beforeEach(() => {
  undoToasts.length = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("attachments", () => {
  it("without attachments the attach control is absent", () => {
    session(false);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render([file({ id: "a1", name: "shot.png", contentType: "image/png" })]);
    expect(host.querySelector("input[type=file]")).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("Attach"))).toBe(false);
    expect(host.querySelector("img, video")).toBeNull();
    // No paste (or drop) handler either.
    paste([new File(["x"], "shot.png", { type: "image/png" })]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a file over 10 MB is refused before sending", async () => {
    session(true);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const error = vi.spyOn(toast, "error");
    render();
    const input = host.querySelector<HTMLInputElement>("input[type=file]")!;
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.png", { type: "image/png" });
    Object.defineProperty(input, "files", { value: [big], configurable: true });
    await act(async () => void input.dispatchEvent(new Event("change", { bubbles: true })));
    expect(fetch).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith("That file is over 10 MB. Choose a smaller one.");
  });

  it("shows images inline, plays video, links other files, and removes through attachment.remove after Undo's window", () => {
    session(true);
    render([
      file({ id: "a1", name: "shot.png", contentType: "image/png" }),
      file({ id: "a2", name: "clip.mp4", contentType: "video/mp4" }),
      file({ id: "a3", name: "spec.pdf", contentType: "application/pdf", size: 3 * 1024 * 1024 }),
    ]);
    expect(host.querySelector("img")?.getAttribute("src")).toBe("/api/w/w1/files/a1");
    expect(host.querySelector("video")?.getAttribute("src")).toBe("/api/w/w1/files/a2");
    const link = [...host.querySelectorAll("a")].find((a) => a.textContent === "spec.pdf");
    expect(link?.getAttribute("href")).toBe("/api/w/w1/files/a3");
    expect(host.textContent).toContain("3.0 MB");
    expect(host.textContent).toContain("Ana Ruiz");

    vi.useFakeTimers();
    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove spec.pdf"]')!;
    act(() => remove.click());
    // Hidden at once; nothing sent until the window ends.
    expect(host.textContent).not.toContain("spec.pdf");
    expect(mutate).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(REMOVE_UNDO_MS - 1));
    expect(mutate).not.toHaveBeenCalled();
    act(() => void vi.advanceTimersByTime(1));
    expect(mutate).toHaveBeenCalledWith([{ kind: "attachment.remove", attachmentId: "a3" }]);
    vi.useRealTimers();
  });

  it("Undo shows the file again and sends nothing", () => {
    session(true);
    vi.useFakeTimers();
    render([file({ id: "a4", name: "keep.pdf", contentType: "application/pdf" })]);
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove keep.pdf"]')!.click());
    expect(host.textContent).not.toContain("keep.pdf");
    expect(undoToasts).toHaveLength(1);
    expect(undoToasts[0]!.message).toBe("Attachment removed");
    act(() => undoToasts[0]!.undo());
    expect(host.textContent).toContain("keep.pdf");
    act(() => void vi.advanceTimersByTime(REMOVE_UNDO_MS * 2));
    expect(mutate).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("the undo toast pauses on hover and focus", () => {
    session(true);
    vi.useFakeTimers();
    render([file({ id: "a6", name: "held.pdf", contentType: "application/pdf" })]);
    // Sonner's toast list, as the Toaster renders it.
    const toaster = document.createElement("ol");
    toaster.setAttribute("data-sonner-toaster", "");
    const undo = document.createElement("button");
    undo.textContent = "Undo";
    toaster.append(undo);
    document.body.append(toaster);
    try {
      act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove held.pdf"]')!.click());
      act(() => void vi.advanceTimersByTime(REMOVE_UNDO_MS - 1000));

      // Hovered: the clock stops for as long as the pointer stays.
      act(() => void undo.dispatchEvent(new Event("pointerover", { bubbles: true })));
      act(() => void vi.advanceTimersByTime(REMOVE_UNDO_MS * 3));
      expect(mutate).not.toHaveBeenCalled();
      act(() => void host.dispatchEvent(new Event("pointerover", { bubbles: true })));

      // Focused (a keyboard user on Undo): stopped again.
      act(() => void vi.advanceTimersByTime(500));
      act(() => undo.focus());
      act(() => void vi.advanceTimersByTime(REMOVE_UNDO_MS * 3));
      expect(mutate).not.toHaveBeenCalled();
      act(() => undo.blur());

      // The rest of the window (1000 ms less the 500 already run) still counts.
      act(() => void vi.advanceTimersByTime(499));
      expect(mutate).not.toHaveBeenCalled();
      act(() => void vi.advanceTimersByTime(1));
      expect(mutate).toHaveBeenCalledWith([{ kind: "attachment.remove", attachmentId: "a6" }]);
    } finally {
      toaster.remove();
      vi.useRealTimers();
    }
  });

  it("a pending removal is sent at sign-out", async () => {
    session(true);
    const order: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        order.push(`fetch ${url}`);
        return new Response("{}", { status: 200 });
      }),
    );
    render([file({ id: "a7", name: "late.pdf", contentType: "application/pdf" })]);
    mutate.mockImplementation(() => {
      order.push("attachment.remove");
      return "tx-1";
    });
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove late.pdf"]')!.click());
    expect(mutate).not.toHaveBeenCalled();
    await act(() => signOut());
    expect(mutate).toHaveBeenCalledWith([{ kind: "attachment.remove", attachmentId: "a7" }]);
    // Sent before the server ends the session, while the socket is still open.
    expect(order).toEqual(["attachment.remove", "fetch /api/auth/sign-out"]);
  });

  it("leaving the issue sends a pending removal at once", () => {
    session(true);
    render([file({ id: "a5", name: "gone.pdf", contentType: "application/pdf" })]);
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Remove gone.pdf"]')!.click());
    expect(mutate).not.toHaveBeenCalled();
    act(() => root.render(<p>Another page</p>));
    expect(mutate).toHaveBeenCalledWith([{ kind: "attachment.remove", attachmentId: "a5" }]);
  });

  it("a finished upload's row goes once its attachment arrives, and a removal never brings it back", async () => {
    session(true);
    let answer: (r: Response) => void = () => {};
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))));
    render();
    paste([new File(["x"], "notes.png", { type: "image/png" })]);
    const row = file({ id: "a9", name: "notes.png", contentType: "image/png" });
    await act(async () => answer(new Response(JSON.stringify(row), { status: 201 })));
    // Done, but its row has not arrived: still in its upload row.
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
    act(() => runInAction(() => (shown.push(row), known.add("a9"))));
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(0);
    expect(host.querySelectorAll("li")).toHaveLength(1);
    // Removed: hidden by the store, still known. Nothing comes back.
    act(() => runInAction(() => shown.clear()));
    expect(host.querySelectorAll("li")).toHaveLength(0);
  });

  it("a viewer sees the files, with no Attach, drop or paste", () => {
    session(true);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    render([file({ id: "a1", name: "spec.pdf", contentType: "application/pdf", uploaderId: "u2" })], "viewer");
    expect(host.textContent).toContain("spec.pdf");
    expect(host.querySelector("input[type=file]")).toBeNull();
    expect([...host.querySelectorAll("button")].some((b) => b.textContent?.includes("Attach"))).toBe(false);
    expect(host.querySelector('button[aria-label="Remove spec.pdf"]')).toBeNull();
    expect(paste([new File(["x"], "shot.png", { type: "image/png" })])).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a paste of text and an image into a field stays a paste of text", () => {
    session(true);
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    render();
    const field = document.createElement("textarea");
    host.querySelector("p")!.append(field);
    const image = new File(["x"], "cell.png", { type: "image/png" });
    expect(paste([image], ["text/plain", "Files"], field)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    // An image alone is still attached from a field.
    expect(paste([image], ["Files"], field)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a paste with files uploads each one, showing it in its own row while it runs", async () => {
    session(true);
    let answer: (r: Response) => void = () => {};
    const fetch = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetch);
    render();
    paste([new File(["x"], "pasted.png", { type: "image/png" })]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("pasted.png");
    await act(async () => answer(new Response(JSON.stringify({ error: "attachments_limit", limit: "storage" }), { status: 507 })));
    expect(host.querySelector('[role="status"]')).toBeNull();
  });
});
