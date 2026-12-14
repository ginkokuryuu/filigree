// The sync status in the sidebar footer (UI layout spec §1): Live · Syncing (with first-load
// progress) · Offline, with the number of issues whose changes are not sent yet · Reconnecting.
// While a local write has failed and is not made good (store/persist.ts `UnsavedWrites`, Task 2.9), it
// says "Changes could not be saved on this device" instead, on the urgent (error) dot, wrapping rather
// than truncating: it is the one state the user must read in full.
import { observer } from "mobx-react-lite";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import type { SyncStatus as Status } from "@/sync/sync-client";
import type { WorkspaceStore } from "@/store/workspace-store";

/** Issues with a local change the server has not acknowledged yet. */
function issuesWithUnsentChanges(store: WorkspaceStore): number {
  let n = 0;
  for (const issue of store.issues.values()) if (issue.pending) n++;
  return n;
}

const DOT: Record<Status, string> = {
  live: "bg-live",
  syncing: "bg-ink-3 animate-pulse motion-reduce:animate-none",
  connecting: "bg-ink-3 animate-pulse motion-reduce:animate-none",
  offline: "bg-waiting",
};

const UNSAVED_LABEL = "Changes could not be saved on this device";

export const SyncStatus = observer(function SyncStatus({ className }: { className?: string }) {
  const { store, client, unsaved } = useWorkspace();
  const status = client.status;
  const progress = client.loadProgress;

  if (unsaved.any) {
    return (
      <div
        role="status"
        data-testid="sync-status"
        data-status={status}
        data-unsaved="true"
        className={cn("flex min-w-0 items-start gap-1.5 text-xs text-ink", className)}
      >
        {/* Centred on the first 16px line. */}
        <span aria-hidden className="mt-[4.5px] size-[7px] shrink-0 rounded-full bg-urgent" />
        <span className="min-w-0 font-semibold text-balance">{UNSAVED_LABEL}</span>
      </div>
    );
  }

  let label: string;
  let detail: string | null = null;
  switch (status) {
    case "live":
      label = "Live";
      break;
    case "syncing":
      label = "Syncing";
      if (!progress.done && progress.pages > 0) detail = `${progress.pages} ${progress.pages === 1 ? "page" : "pages"} loaded`;
      break;
    case "connecting":
      label = "Reconnecting";
      break;
    case "offline": {
      label = "Offline";
      // Counted only while offline: it reads every issue.
      const waiting = issuesWithUnsentChanges(store);
      if (waiting > 0) detail = `${waiting} ${waiting === 1 ? "issue" : "issues"} with unsent changes`;
      break;
    }
  }

  return (
    <div
      role="status"
      data-testid="sync-status"
      data-status={status}
      className={cn("flex min-w-0 items-center gap-1.5 text-xs text-ink-2", className)}
    >
      <span aria-hidden className={cn("size-[7px] shrink-0 rounded-full", DOT[status])} />
      <span className={cn("shrink-0", status === "offline" && "font-semibold text-ink")}>{label}</span>
      {detail !== null && <span className="truncate">— {detail}</span>}
    </div>
  );
});
