import type { Attachment, Member } from "@filigree/domain";
import { observable, runInAction, type ObservableMap } from "mobx";
import { act, useContext } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { FileViewerProvider } from "./attachment-viewer";
import { FileContext } from "./file-context";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const me: Member = {
  userId: "u1",
  role: "member",
  name: "Ana Ruiz",
  image: null,
  joinedAt: 1,
};
const issue = { id: "i1", projectId: "p1" } as IssueView;
const file = (id: string, name: string, contentType: Attachment["contentType"], createdAt: number): Attachment => ({
  id,
  name,
  contentType,
  createdAt,
  issueId: "i1",
  projectId: "p1",
  size: 2048,
  uploaderId: "u1",
  removedAt: null,
});

let host: HTMLDivElement;
let root: Root;
let all: ObservableMap<string, Attachment>;

function Opener({ id }: { id: string }) {
  const files = useContext(FileContext)!;
  return (
    <button type="button" onClick={() => files.open(id)}>
      open {id}
    </button>
  );
}

function render(): void {
  all = observable.map(
    [file("a1", "one.png", "image/png", 1), file("a2", "spec.pdf", "application/pdf", 2), file("a3", "three.png", "image/png", 3)].map((a) => [
      a.id,
      a,
    ]),
    { deep: false },
  );
  const store = {
    attachments: all,
    attachmentsOf: (issueId: string) => [...all.values()].filter((a) => a.issueId === issueId),
    members: new Map([[me.userId, me]]),
  };
  const runtime = {
    workspace: { id: "w1", name: "Team", slug: "team" },
    user: {
      id: me.userId,
      name: me.name,
      email: "ana@example.com",
      image: null,
    },
    store,
    client: { mutate: () => "tx-1" },
  } as unknown as WorkspaceRuntime;
  act(() =>
    root.render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <FileViewerProvider issue={issue}>
          <Opener id="a2" />
        </FileViewerProvider>
      </WorkspaceRuntimeProvider>,
    ),
  );
}

const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const press = (key: string) => act(() => void dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("attachment viewer", () => {
  it("mounts no dialog while nothing is open", () => {
    render();
    expect(dialog()).toBeNull();
  });

  it("opens a file with no preview as a download card", () => {
    render();
    act(() => host.querySelector("button")!.click());
    const d = dialog()!;
    expect(d.getAttribute("aria-labelledby")).not.toBeNull();
    expect(document.getElementById(d.getAttribute("aria-labelledby")!)?.textContent).toBe("spec.pdf");
    expect(d.textContent).toContain("Previews aren't available for this file.");
    expect(d.textContent).toContain("2 KB \u00b7 Ana Ruiz");
    expect(d.textContent).toContain("2 of 3");
    const links = [...d.querySelectorAll("a")].filter((a) => a.textContent?.trim() === "Download");
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l.getAttribute("href")).toBe("/api/w/w1/files/a2");
  });

  it("ArrowRight steps to the next file and stops at the end", () => {
    render();
    act(() => host.querySelector("button")!.click());
    press("ArrowRight");
    expect(dialog()!.querySelector('img[alt="three.png"]')).not.toBeNull();
    expect(dialog()!.textContent).toContain("3 of 3");
    expect(dialog()!.querySelector('[aria-label="Next file"]')!.getAttribute("aria-disabled")).toBe("true");
    press("ArrowRight");
    expect(dialog()!.textContent).toContain("3 of 3");
  });

  it("keeps Next focusable, aria-disabled and not disabled at the end of a two-file list", () => {
    render();
    act(() => runInAction(() => all.delete("a3")));
    act(() => host.querySelector("button")!.click());
    press("ArrowLeft");
    expect(dialog()!.textContent).toContain("1 of 2");
    const next = dialog()!.querySelector<HTMLButtonElement>('[aria-label="Next file"]')!;
    next.focus();
    act(() => next.click());
    expect(dialog()!.textContent).toContain("2 of 2");
    expect(document.activeElement).toBe(next);
    expect(next.hasAttribute("disabled")).toBe(false);
    expect(next.getAttribute("aria-disabled")).toBe("true");
    act(() => next.click());
    expect(dialog()!.textContent).toContain("2 of 2");
    press("ArrowLeft");
    expect(dialog()!.textContent).toContain("1 of 2");
  });

  it("closes when the open file is removed", () => {
    render();
    act(() => host.querySelector("button")!.click());
    press("ArrowRight");
    act(() => runInAction(() => all.delete("a3")));
    expect(dialog()).toBeNull();
  });

  it("returns focus to where it was after Escape", async () => {
    render();
    const opener = host.querySelector("button")!;
    opener.focus();
    act(() => opener.click());
    await act(async () => void dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(opener);
  });
});
