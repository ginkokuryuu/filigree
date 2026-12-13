import type { Attachment, Member } from "@filigree/domain";
import { observable, runInAction, type IObservableArray, type ObservableSet } from "mobx";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMe } from "@/lib/session";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { AttachmentDropZone, IssueAttachments } from "./attachments";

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

  it("shows images inline, plays video, links other files, and removes through attachment.remove", () => {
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

    const remove = host.querySelector<HTMLButtonElement>('button[aria-label="Remove spec.pdf"]')!;
    act(() => remove.click());
    expect(mutate).toHaveBeenCalledWith([{ kind: "attachment.remove", attachmentId: "a3" }]);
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
