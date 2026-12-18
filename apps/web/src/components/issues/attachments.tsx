// An issue's attachments (Task 2.3, decision 0006; layout spec §5): the list under the description and the
// ways to add one: the Attach button, a drop anywhere on the issue, and a paste of files. Every upload goes
// through the Worker (`uploadAttachment`); `fetch` reports no progress, so each upload shows an
// indeterminate state in its own row, never a navigation spinner, and a refusal becomes a toast. Images
// show inline from `/api/w/:id/files/:attachmentId` (immutable, so the browser caches them), video plays in
// a `<video>`, and anything else is a download link. Remove follows the layout spec's undo pattern (§6): ✕ hides
// the file at once and shows "Attachment removed · Undo"; `attachment.remove` is sent about 5 s later, or at
// once when the issue page goes away, the browser leaves the page or the user signs out (`pendingRemovals`).
// The window pauses while the toast is hovered or focused (WCAG 2.2.1). Undo shows the file
// again with no server call. Once sent, removed rows are hidden by the store. Without file storage on the
// deployment (`features.attachments` false) the section and the drop and paste handlers are absent.
import { ATTACHMENT_TYPES, canRemoveAttachment, type Attachment } from "@filigree/domain";
import { FileText, Paperclip, X } from "lucide-react";
import { observable, runInAction } from "mobx";
import { observer } from "mobx-react-lite";
import { createContext, useContext, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import { FileContext } from "@/components/issues/file-context";
import { formatBytes, openOnClick } from "@/components/issues/file-references";
import { ReadOnlyIssue, useCanEdit } from "@/components/issues/pickers";
import { Button } from "@/components/ui/button";
import { attachmentsOn } from "@/lib/session";
import { uploadAttachment } from "@/lib/upload";
import { UNDO_MS, undoToast, type UndoToast } from "@/lib/undo";
import { flushAtSignOut, useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

/**
 * An upload in flight, or done and waiting for the store to hold its attachment (`attachmentId`), which the
 * fan-out brings. Once the store holds it, shown or already removed, the upload's row goes for good.
 */
interface Upload {
  key: number;
  name: string;
  attachmentId: string | null;
}

interface Uploads {
  list: readonly Upload[];
  add: (files: readonly File[]) => void;
  /** Drops finished uploads whose attachment the store now holds. */
  settle: (keys: readonly number[]) => void;
  /** Whether this user may add files here (`issue.write`): a viewer sees the list only. */
  canAdd: boolean;
}

const UploadsContext = createContext<Uploads | null>(null);

let nextKey = 0;

/**
 * The issue's uploads: started here, cancelled when the issue page goes away or shows another issue (the
 * page is keyed by issue).
 */
function useUploads(workspaceId: string, issueId: string, canAdd: boolean): Uploads {
  const [list, setList] = useState<Upload[]>([]);
  const controllers = useRef(new Set<AbortController>());
  useEffect(() => {
    const open = controllers.current;
    return () => {
      for (const c of open) c.abort();
    };
  }, []);
  const settle = (keys: readonly number[]) => setList((l) => l.filter((u) => !keys.includes(u.key)));
  const add = (files: readonly File[]) => {
    for (const file of files) {
      const key = nextKey++;
      const controller = new AbortController();
      controllers.current.add(controller);
      setList((l) => [...l, { key, name: file.name, attachmentId: null }]);
      void uploadAttachment(workspaceId, issueId, file, controller.signal).then((result) => {
        controllers.current.delete(controller);
        if (controller.signal.aborted) return;
        if (result.ok) {
          setList((l) => l.map((u) => (u.key === key ? { ...u, attachmentId: result.value.id } : u)));
        } else {
          setList((l) => l.filter((u) => u.key !== key));
          if (result.message !== null) toast.error(result.message);
        }
      });
    }
  };
  return { list, add, settle, canAdd };
}

export { formatBytes };

/** How long "Attachment removed · Undo" waits before the removal is sent: the shared Undo window (layout spec §6). */
export const REMOVE_UNDO_MS = UNDO_MS;

interface PendingRemoval {
  issueId: string;
  /** Sends `attachment.remove`. */
  send: () => void;
  /** Its "Attachment removed · Undo" toast and window. */
  undo: UndoToast;
}

/**
 * Removals waiting out their undo window, by attachment id: hidden from the list at once, sent when the window
 * ends (`commitRemoval`) or dropped by Undo (`undoRemoval`). The server deletes the file's bytes after the
 * commit and no restore exists, so nothing is sent until the window ends.
 */
const pendingRemovals = observable.map<string, PendingRemoval>({}, { deep: false });

/** Sends a pending removal now. A failure to send shows the file again with an error toast. */
function commitRemoval(attachmentId: string): void {
  const p = pendingRemovals.get(attachmentId);
  if (p === undefined) return;
  p.undo.dismiss();
  try {
    // Before the entry goes, so the store hides the row in the same reaction and it never flickers back.
    p.send();
  } catch (e) {
    toast.error(`The file couldn't be removed: ${e instanceof Error ? e.message : String(e)}`);
  }
  runInAction(() => pendingRemovals.delete(attachmentId));
}

/** Undo: the file shows again; nothing was sent. */
function undoRemoval(attachmentId: string): void {
  const p = pendingRemovals.get(attachmentId);
  if (p === undefined) return;
  p.undo.dismiss();
  runInAction(() => pendingRemovals.delete(attachmentId));
}

/** Hides the attachment, offers Undo, and sends the removal when the window ends. */
function scheduleRemoval(attachmentId: string, issueId: string, send: () => void): void {
  if (pendingRemovals.has(attachmentId)) return;
  // The toast stays until the window ends (`undoToast` keeps the time, pausing on hover and focus).
  const undo = undoToast("Attachment removed", () => undoRemoval(attachmentId), { ms: REMOVE_UNDO_MS, onExpire: () => commitRemoval(attachmentId) });
  runInAction(() => pendingRemovals.set(attachmentId, { issueId, send, undo }));
}

// Leaving the page (a reload, closing the tab, following a link out) sends what is pending: the frame goes out
// on an open socket. When it cannot (no socket, and the outbox write does not finish before the page goes),
// the removal is lost, which is the safe way round: the file stays.
const commitAll = () => {
  for (const id of [...pendingRemovals.keys()]) commitRemoval(id);
};
if (typeof window !== "undefined") window.addEventListener("pagehide", commitAll);
// Signing out sends them too, while the socket is still open; one left in the outbox is discarded and counted.
flushAtSignOut(commitAll);

/** Whether the attachment waits out its Undo window (hidden from the list). Observable. */
export function isRemovalPending(id: string): boolean {
  return pendingRemovals.has(id);
}

/** The list's order: oldest first, the id breaking a tie. */
export function byCreated(a: Attachment, b: Attachment): number {
  return a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);
}

/** Inside a box that inserts its own uploads (use-file-insert.tsx), which handles its pastes and drops. */
const inFileInsert = (target: EventTarget | null) => target instanceof Element && target.closest("[data-file-insert]") !== null;

const hasFiles = (types: readonly string[] | DOMStringList | undefined) => types !== undefined && Array.from(types).includes("Files");

/** A text field, where a paste of text must stay a paste of text. */
const isTextField = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("textarea, input") !== null);

/** The visible part of an element's box, inset 8px: where the drop ring is drawn. */
type Ring = { top: number; left: number; width: number; height: number };
function ringOf(el: Element): Ring {
  const r = el.getBoundingClientRect();
  const top = Math.max(r.top, 0);
  const bottom = Math.min(r.bottom, window.innerHeight);
  return { top: top + 8, left: r.left + 8, width: Math.max(0, r.width - 16), height: Math.max(0, bottom - top - 16) };
}

/**
 * The issue's content, as the place files can be dropped or pasted onto. With file storage off, or for a
 * viewer, it is a plain wrapper with no handlers.
 */
export const AttachmentDropZone = observer(function AttachmentDropZone({
  issue,
  className,
  children,
}: {
  issue: IssueView;
  className?: string;
  children: ReactNode;
}) {
  const { workspace } = useWorkspace();
  const canAdd = useCanEdit();
  const uploads = useUploads(workspace.id, issue.id, canAdd);
  const [ring, setRing] = useState<Ring | null>(null);
  const depth = useRef(0);
  if (!attachmentsOn()) return <div className={className}>{children}</div>;
  if (!canAdd) {
    return (
      <UploadsContext.Provider value={uploads}>
        <div className={className}>{children}</div>
      </UploadsContext.Provider>
    );
  }

  const onDragEnter = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    depth.current++;
    // Drawn over the zone's visible part (it may be scrolled, or taller than the window), not its whole box.
    setRing(ringOf(e.currentTarget));
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setRing(null);
  };
  const onDragOver = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    e.preventDefault();
    depth.current = 0;
    setRing(null);
    if (inFileInsert(e.target)) return;
    uploads.add([...e.dataTransfer.files]);
  };
  const onPaste = (e: ClipboardEvent) => {
    if (inFileInsert(e.target)) return;
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    // Into a field, a clipboard that also holds text (an office app copies both) pastes the text.
    if (isTextField(e.target) && Array.from(e.clipboardData?.types ?? []).includes("text/plain")) return;
    e.preventDefault();
    uploads.add(files);
  };

  return (
    <UploadsContext.Provider value={uploads}>
      <div className={className} onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={onDragOver} onDrop={onDrop} onPaste={onPaste}>
        {children}
        {/* In the body: a pane with layout containment (the Inbox's `@container` issue pane) would be the
            containing block of a `fixed` element and shift the ring by its own offset. */}
        {ring !== null &&
          createPortal(
            <div
              aria-hidden
              style={ring}
              className="pointer-events-none fixed z-20 flex items-center justify-center rounded-md border-2 border-dashed border-water bg-selected text-sm font-semibold text-ink"
            >
              Drop to attach
            </div>,
            document.body,
          )}
      </div>
    </UploadsContext.Provider>
  );
});

/** The list under the description and the Attach button (not for a viewer). Nothing without file storage. */
export const IssueAttachments = observer(function IssueAttachments({ issue }: { issue: IssueView }) {
  const { store } = useWorkspace();
  const uploads = useContext(UploadsContext);
  const input = useRef<HTMLInputElement>(null);
  // A finished upload's attachment the store now holds (shown, or already removed): its row goes for good,
  // so a later removal never brings it back as "Uploading".
  const settled = (uploads?.list ?? []).filter((u) => u.attachmentId !== null && store.attachmentKnown(u.attachmentId)).map((u) => u.key);
  const settledKey = settled.join(",");
  useEffect(() => {
    if (settled.length > 0) uploads?.settle(settled);
    // `settledKey` names `settled`.
  }, [settledKey]);
  // Leaving the issue (another page, another issue) sends its pending removals at once.
  useEffect(
    () => () => {
      for (const [id, p] of [...pendingRemovals]) if (p.issueId === issue.id) commitRemoval(id);
    },
    [issue.id],
  );
  if (!attachmentsOn() || uploads === null) return null;

  const rows = store
    .attachmentsOf(issue.id)
    .filter((a) => !pendingRemovals.has(a.id))
    .sort(byCreated);
  const inFlight = uploads.list.filter((u) => !settled.includes(u.key));
  if (!uploads.canAdd && rows.length === 0) return null;

  return (
    <section aria-label="Attachments" className="flex flex-col gap-2">
      {(rows.length > 0 || inFlight.length > 0) && (
        <ul className="flex flex-col gap-2">
          {rows.map((a) => (
            <AttachmentItem key={a.id} attachment={a} />
          ))}
          {inFlight.map((u) => (
            <li key={`upload-${u.key}`} role="status" className="flex h-10 items-center gap-3 rounded-md border bg-field px-3 text-sm">
              <Paperclip aria-hidden className="size-4 shrink-0 text-ink-2" />
              <span className="min-w-0 truncate">{u.name}</span>
              <span aria-hidden className="relative ml-auto h-0.5 w-16 shrink-0 overflow-hidden rounded-[1px] bg-border">
                <span className="absolute inset-y-0 left-0 w-1/3 bg-water motion-safe:animate-[upload-sweep_1.1s_cubic-bezier(0.22,1,0.36,1)_infinite]" />
              </span>
              <span className="sr-only">Uploading</span>
            </li>
          ))}
        </ul>
      )}
      {uploads.canAdd && (
        <div>
          <Button variant="ghost" size="sm" className="-ml-2.5 text-ink-2 hover:text-ink" onClick={() => input.current?.click()}>
            <Paperclip />
            Attach
          </Button>
          <input
            ref={input}
            type="file"
            multiple
            accept={ATTACHMENT_TYPES.join(",")}
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={(e) => {
              const files = [...(e.target.files ?? [])];
              e.target.value = "";
              uploads.add(files);
            }}
          />
        </div>
      )}
    </section>
  );
});

const AttachmentItem = observer(function AttachmentItem({ attachment: a }: { attachment: Attachment }) {
  const { workspace, store, client, user } = useWorkspace();
  const host = store.projects?.get(a.projectId)?.host;
  const url = `/api/w/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(a.id)}${host ? `?p=${encodeURIComponent(a.projectId)}` : ""}`;
  const uploader = store.members.get(a.uploaderId)?.name ?? "a former member";
  const me = store.members.get(user.id);
  // On a deleted issue's page nothing is removed (the server takes no op on it but a restore).
  const readOnly = useContext(ReadOnlyIssue);
  const mayRemove = !readOnly && me !== undefined && canRemoveAttachment(me, a);
  const image = a.contentType.startsWith("image/");
  const video = a.contentType.startsWith("video/");

  const viewer = useContext(FileContext);
  const onOpen = viewer === null ? undefined : openOnClick(() => viewer.open(a.id));

  const remove = () => scheduleRemoval(a.id, a.issueId, () => client.mutate([{ kind: "attachment.remove", attachmentId: a.id }]));

  const meta = (
    <div className="flex min-h-10 items-center gap-3 px-3 text-sm">
      {!image && !video && <FileText aria-hidden className="size-4 shrink-0 text-ink-2" />}
      <a
        href={url}
        onClick={onOpen}
        className="min-w-0 truncate rounded-sm outline-none hover:underline hover:underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring"
      >
        {a.name}
      </a>
      <span className="shrink-0 text-xs text-ink-2 tabular-nums">{formatBytes(a.size)}</span>
      <span className="hidden min-w-0 truncate text-xs text-ink-2 sm:inline">{uploader}</span>
      {mayRemove && (
        <Button variant="ghost" size="icon-xs" aria-label={`Remove ${a.name}`} onClick={remove} className="ml-auto text-ink-2 hover:text-ink">
          <X />
        </Button>
      )}
    </div>
  );

  return (
    <li className="overflow-hidden rounded-md border bg-field">
      {image && (
        <a href={url} target="_blank" rel="noopener" onClick={onOpen} className="block bg-group outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
          <img src={url} alt={a.name} loading="lazy" className="mx-auto max-h-80 w-auto max-w-full object-contain" />
        </a>
      )}
      {video && <video src={url} controls preload="metadata" className="max-h-80 w-full bg-group" />}
      {(image || video) && <div className="border-t" />}
      {meta}
    </li>
  );
});
