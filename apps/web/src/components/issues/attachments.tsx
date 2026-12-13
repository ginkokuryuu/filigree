// An issue's attachments (Task 2.3, decision 0006; layout spec §5): the list under the description and the
// ways to add one: the Attach button, a drop anywhere on the issue, and a paste of files. Every upload goes
// through the Worker (`uploadAttachment`); `fetch` reports no progress, so each upload shows an
// indeterminate state in its own row, never a navigation spinner, and a refusal becomes a toast. Images
// show inline from `/api/w/:id/files/:attachmentId` (immutable, so the browser caches them), video plays in
// a `<video>`, and anything else is a download link. Remove sends `attachment.remove`; removed rows are
// hidden by the store. Without file storage on the deployment (`features.attachments` false) the section and
// the drop and paste handlers are absent.
import { ATTACHMENT_TYPES, canRemoveAttachment, type Attachment } from "@filigree/domain";
import { FileText, Paperclip, X } from "lucide-react";
import { observer } from "mobx-react-lite";
import { createContext, useContext, useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { attachmentsOn } from "@/lib/session";
import { uploadAttachment } from "@/lib/upload";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

/** An upload in flight, or done and waiting for its row to arrive by fan-out (`attachmentId`). */
interface Upload {
  key: number;
  name: string;
  attachmentId: string | null;
}

interface Uploads {
  list: readonly Upload[];
  add: (files: readonly File[]) => void;
}

const UploadsContext = createContext<Uploads | null>(null);

let nextKey = 0;

/** The issue's uploads: started here, cancelled when the issue page goes away. */
function useUploads(workspaceId: string, issueId: string): Uploads {
  const [list, setList] = useState<Upload[]>([]);
  const controllers = useRef(new Set<AbortController>());
  useEffect(() => {
    const open = controllers.current;
    return () => {
      for (const c of open) c.abort();
    };
  }, []);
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
  return { list, add };
}

/** `2.4 MB`, `830 KB`, `12 bytes`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const hasFiles = (types: readonly string[] | DOMStringList | undefined) => types !== undefined && Array.from(types).includes("Files");

/**
 * The issue's content, as the place files can be dropped or pasted onto. With file storage off it is a plain
 * wrapper with no handlers.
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
  const uploads = useUploads(workspace.id, issue.id);
  const [over, setOver] = useState(false);
  const depth = useRef(0);
  if (!attachmentsOn()) return <div className={className}>{children}</div>;

  const onDragEnter = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    depth.current++;
    setOver(true);
  };
  const onDragLeave = (e: DragEvent) => {
    if (!hasFiles(e.dataTransfer.types)) return;
    depth.current = Math.max(0, depth.current - 1);
    if (depth.current === 0) setOver(false);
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
    setOver(false);
    uploads.add([...e.dataTransfer.files]);
  };
  const onPaste = (e: ClipboardEvent) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    e.preventDefault();
    uploads.add(files);
  };

  return (
    <UploadsContext.Provider value={uploads}>
      <div className={cn("relative", className)} onDragEnter={onDragEnter} onDragLeave={onDragLeave} onDragOver={onDragOver} onDrop={onDrop} onPaste={onPaste}>
        {children}
        {over && (
          <div
            aria-hidden
            className="pointer-events-none absolute inset-2 z-20 flex items-center justify-center rounded-md border-2 border-dashed border-water bg-selected text-sm font-semibold text-ink"
          >
            Drop to attach
          </div>
        )}
      </div>
    </UploadsContext.Provider>
  );
});

/** The list under the description and the Attach button. Nothing without file storage. */
export const IssueAttachments = observer(function IssueAttachments({ issue }: { issue: IssueView }) {
  const { store } = useWorkspace();
  const uploads = useContext(UploadsContext);
  const input = useRef<HTMLInputElement>(null);
  if (!attachmentsOn() || uploads === null) return null;

  const rows = store.attachmentsOf(issue.id).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const shown = new Set(rows.map((a) => a.id));
  // An upload stays in its row until its attachment arrives by fan-out.
  const inFlight = uploads.list.filter((u) => u.attachmentId === null || !shown.has(u.attachmentId));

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
    </section>
  );
});

const AttachmentItem = observer(function AttachmentItem({ attachment: a }: { attachment: Attachment }) {
  const { workspace, store, client, user } = useWorkspace();
  const url = `/api/w/${encodeURIComponent(workspace.id)}/files/${encodeURIComponent(a.id)}`;
  const uploader = store.members.get(a.uploaderId)?.name ?? "a former member";
  const me = store.members.get(user.id);
  const mayRemove = me !== undefined && canRemoveAttachment(me, a);
  const image = a.contentType.startsWith("image/");
  const video = a.contentType.startsWith("video/");

  const remove = () => {
    try {
      client.mutate([{ kind: "attachment.remove", attachmentId: a.id }]);
    } catch (e) {
      toast.error(`The file couldn't be removed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const meta = (
    <div className="flex min-h-10 items-center gap-3 px-3 text-sm">
      {!image && !video && <FileText aria-hidden className="size-4 shrink-0 text-ink-2" />}
      <a
        href={url}
        download={image || video ? undefined : a.name}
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
        <a href={url} target="_blank" rel="noopener" className="block bg-group outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">
          <img src={url} alt={a.name} loading="lazy" className="mx-auto max-h-80 w-auto max-w-full object-contain" />
        </a>
      )}
      {video && <video src={url} controls preload="metadata" className="max-h-80 w-full bg-group" />}
      {(image || video) && <div className="border-t" />}
      {meta}
    </li>
  );
});
