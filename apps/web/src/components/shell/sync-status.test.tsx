import "fake-indexeddb/auto";
import type { Transaction } from "@filigree/sync";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WorkspaceRuntimeProvider, type WorkspaceRuntime } from "@/lib/workspace-runtime";
import { installErrorReporting, type ClientErrorReport } from "@/perf/report-errors";
import { openPersistence, type Persistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { SyncStatus } from "./sync-status";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ME = "u1";
const UNSAVED = "Changes could not be saved on this device";

let host: HTMLDivElement;
let root: Root;
let persistence: Persistence;
let uninstall: () => void;
let sent: ClientErrorReport[];

beforeEach(async () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  sent = [];
  uninstall = installErrorReporting({
    target: new EventTarget(),
    origin: "https://filigree.test",
    route: () => "/w/$slug/issues",
    release: "rel-1",
    send: (body) => {
      sent.push(JSON.parse(body) as ClientErrorReport);
      return Promise.resolve();
    },
  });
  persistence = await openPersistence({ userId: ME, workspaceId: `w-${crypto.randomUUID()}` });
});

afterEach(async () => {
  act(() => root.unmount());
  host.remove();
  uninstall();
  vi.restoreAllMocks();
  await persistence.close();
});

async function render(): Promise<WorkspaceStore> {
  const store = new WorkspaceStore(persistence, { userId: ME });
  await store.load();
  const runtime = {
    store,
    client: { status: "live", loadProgress: { pages: 0, done: true } },
    unsaved: persistence.unsaved,
  } as unknown as WorkspaceRuntime;
  act(() =>
    root.render(
      <WorkspaceRuntimeProvider runtime={runtime}>
        <SyncStatus />
      </WorkspaceRuntimeProvider>,
    ),
  );
  return store;
}

const status = () => host.querySelector<HTMLElement>("[data-testid=sync-status]")!;

/** Settles IndexedDB's callbacks (fake-indexeddb runs them on timers) and React. */
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 20)));

describe("sync status", () => {
  it("a store write failure is reported and shown in the sync status", async () => {
    const store = await render();
    expect(status().textContent).toBe("Live");

    // The disk is full for the next outbox write.
    const quota = new DOMException("The quota has been exceeded.", "QuotaExceededError");
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementationOnce(() => {
      throw quota;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const tx: Transaction = { id: "0190f000-0000-7000-8000-00000000000a", projectId: "p1", ops: [{ kind: "issue.update", issueId: "i1", patch: { title: "Secret title" } }] };
    act(() => store.applyLocal(tx));
    await settle();

    expect(status().textContent).toContain(UNSAVED);
    // The network status stays beside it.
    expect(status().textContent).toBe(`Live${UNSAVED}`);
    expect(status().dataset.status).toBe("live");
    expect(status().dataset.unsaved).toBe("true");
    expect(sent).toEqual([
      { message: `local store write failed (outbox, tx ${tx.id}): QuotaExceededError`, route: "/w/$slug/issues", release: "rel-1" },
    ]);
    expect(JSON.stringify(sent)).not.toContain("Secret title");

    // The retry at the next caught-up writes it: the notice goes.
    await act(() => store.reconcileOutbox());
    await settle();
    expect(status().textContent).toBe("Live");
    expect(status().dataset.unsaved).toBeUndefined();
    expect(sent).toHaveLength(1);
  });
});
