import type { Attachment, Member } from "@filigree/domain";
import { observable, runInAction } from "mobx";
import { act, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setMe } from "@/lib/session";
import { uploadAttachment, type UploadResult } from "@/lib/upload";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { arrivingFiles } from "./file-context";
import { useFileInsert } from "./use-file-insert";

vi.mock("@/lib/upload", () => ({ uploadAttachment: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const issue = { id: "i1", projectId: "p1" } as IssueView;
const png = (name: string) => new File(["x"], name, { type: "image/png" });
const stored = (id: string, name: string): Attachment =>
  ({ id, name, contentType: "image/png", issueId: "i1", projectId: "p1", size: 1, uploaderId: "u1", createdAt: 1, removedAt: null }) as Attachment;

type Hook = ReturnType<typeof useFileInsert>;
let hook: Hook;
let setText: (t: string) => void;
let textOf: () => string;
let field: HTMLTextAreaElement;
let host: HTMLDivElement;
let root: Root;
let pending: ((r: UploadResult<Attachment>) => void)[];
let signals: AbortSignal[];
const known = observable.set<string>();

function Harness({ initial }: { initial: string }) {
  const [text, set] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  setText = set;
  textOf = () => text;
  hook = useFileInsert({ issue, field: ref, label: "Attach files", edit: (change) => set(change) });
  return (
    <div {...hook.zoneProps}>
      <textarea ref={ref} value={text} onChange={(e) => set(e.target.value)} />
      {hook.attachButton}
    </div>
  );
}

function render(role: Member["role"] = "member", initial = ""): void {
  const members = new Map([["u1", { userId: "u1", role, name: "Ana", image: null, joinedAt: 1 } as Member]]);
  const runtime = {
    workspace: { id: "ws1", name: "T", slug: "t" },
    user: { id: "u1", name: "Ana", email: "a@example.com", image: null },
    store: { members, attachmentKnown: (id: string) => known.has(id) },
    client: {},
  } as unknown as WorkspaceRuntime;
  act(() =>
    root.render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <Harness initial={initial} />
      </WorkspaceRuntimeProvider>,
    ),
  );
  field = host.querySelector("textarea")!;
}

beforeEach(() => {
  setMe({ user: { id: "u1", name: "Ana", email: "a@example.com", image: null }, workspaces: [{ id: "ws1", name: "T", slug: "t" }], features: { attachments: true } });
  pending = [];
  signals = [];
  known.clear();
  arrivingFiles.clear();
  vi.mocked(uploadAttachment).mockImplementation(
    (_w, _i, _f, signal) =>
      new Promise((resolve) => {
        signals.push(signal);
        pending.push(resolve);
      }),
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const resolve = (i: number, r: UploadResult<Attachment>) => act(async () => pending[i]!(r));

describe("useFileInsert", () => {
  it("inserts a placeholder then the reference", async () => {
    render();
    act(() => hook.add([png("shot.png")]));
    expect(textOf()).toBe("![Uploading shot.png\u2026]()\n");
    await resolve(0, { ok: true, value: stored("a1", "shot.png") });
    expect(textOf()).toBe("![shot.png](/api/w/ws1/files/a1)\n");
  });

  it("same-named uploads both resolve", async () => {
    render();
    act(() => hook.add([png("shot.png"), png("shot.png")]));
    expect(textOf().match(/Uploading/g)).toHaveLength(2);
    await resolve(1, { ok: true, value: stored("b2", "shot.png") });
    await resolve(0, { ok: true, value: stored("a1", "shot.png") });
    expect(textOf()).not.toContain("Uploading");
    expect(textOf().match(/\]\(\/api\/w\/ws1\/files\/(a1|b2)\)/g)).toHaveLength(2);
  });

  it("a removed placeholder inserts nothing", async () => {
    render();
    act(() => hook.add([png("shot.png")]));
    act(() => setText("hello"));
    await resolve(0, { ok: true, value: stored("a1", "shot.png") });
    expect(textOf()).toBe("hello");
  });

  it("a refused upload removes its placeholder", async () => {
    const error = vi.spyOn(toast, "error");
    render("member", "before\n");
    field.setSelectionRange(7, 7);
    act(() => hook.add([png("big.png")]));
    expect(textOf()).toBe("before\n![Uploading big.png\u2026]()\n");
    await resolve(0, { ok: false, message: "That file is over 10 MB. Choose a smaller one." });
    expect(textOf()).toBe("before\n");
    expect(error).toHaveBeenCalledWith("That file is over 10 MB. Choose a smaller one.");
  });

  it("uploading counts in-flight files", async () => {
    render();
    act(() => hook.add([png("a.png"), png("b.png")]));
    expect(hook.uploading).toBe(2);
    await resolve(0, { ok: true, value: stored("a1", "a.png") });
    expect(hook.uploading).toBe(1);
  });

  it("counts an uploaded id as arriving until the store holds its row", async () => {
    render();
    act(() => hook.add([png("shot.png")]));
    expect(arrivingFiles.has("a1")).toBe(false);
    await resolve(0, { ok: true, value: stored("a1", "shot.png") });
    expect(arrivingFiles.has("a1")).toBe(true);
    act(() => runInAction(() => known.add("a1")));
    expect(arrivingFiles.has("a1")).toBe(false);
  });

  it("stops counting an id as arriving when its row never comes", async () => {
    vi.useFakeTimers();
    try {
      render();
      act(() => hook.add([png("shot.png")]));
      await resolve(0, { ok: true, value: stored("a1", "shot.png") });
      expect(arrivingFiles.has("a1")).toBe(true);
      act(() => void vi.advanceTimersByTime(60_001));
      expect(arrivingFiles.has("a1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names its file input for the box", () => {
    render();
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(input.getAttribute("aria-label")).toBe("Attach files");
    expect(input.getAttribute("aria-hidden")).toBe("true");
    expect(input.tabIndex).toBe(-1);
  });

  it("aborts in-flight uploads on unmount", () => {
    render();
    act(() => hook.add([png("a.png")]));
    act(() => root.unmount());
    expect(signals[0]!.aborted).toBe(true);
    root = createRoot(host);
  });

  it("a paste of files uploads and a paste with text does not", () => {
    render();
    const paste = (files: File[], types: string[]) => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { files, types } });
      act(() => void field.dispatchEvent(event));
      return event.defaultPrevented;
    };
    expect(paste([png("t.png")], ["Files", "text/plain"])).toBe(false);
    expect(pending).toHaveLength(0);
    expect(paste([png("p.png")], ["Files"])).toBe(true);
    expect(pending).toHaveLength(1);
  });

  it("disabled for a viewer", () => {
    render("viewer");
    expect(hook.enabled).toBe(false);
    expect(hook.attachButton).toBeNull();
  });
});
