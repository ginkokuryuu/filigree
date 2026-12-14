// The sync status in the sidebar footer (UI layout spec §1): Live · Syncing (with first-load
// progress) · Offline, with the number of issues whose changes are not sent yet (also before the first connection
// when the network cannot be reached) · Connecting (before the first connection) or Reconnecting.
// While a local write has failed and is not made good (store/persist.ts `UnsavedWrites`, Task 2.9), a second
// line says "Changes could not be saved on this device" under the network status, which stays: the urgent
// error symbol (the error toast's), the sentence in semibold ink, wrapping rather than truncating, since it
// is the one state the user must read in full.
import { OctagonXIcon } from "lucide-react";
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
      label = client.hasBeenLive ? "Reconnecting" : "Connecting";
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
      data-unsaved={unsaved.any ? "true" : undefined}
      className={cn("flex min-w-0 flex-col gap-0.5 text-xs text-ink-2", className)}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <span aria-hidden className={cn("size-[7px] shrink-0 rounded-full", DOT[status])} />
        <span className={cn("shrink-0", status === "offline" && "font-semibold text-ink")}>{label}</span>
        {detail !== null && <span className="truncate">— {detail}</span>}
      </div>
      {unsaved.any && (
        // The 12px symbol is centred under the 7px dot (-2.5px), and the sentence starts where the label does.
        <div className="flex min-w-0 items-start gap-[3.5px]">
          <OctagonXIcon aria-hidden className="mt-0.5 -ml-[2.5px] size-3 shrink-0 text-urgent" />
          <span className="min-w-0 font-semibold text-balance text-ink">{UNSAVED_LABEL}</span>
        </div>
      )}
    </div>
  );
});
