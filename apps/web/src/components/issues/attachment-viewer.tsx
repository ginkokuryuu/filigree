// The attachment viewer: a popup over the issue page that shows one of the issue's files, opened from the
// attachment list or from a reference in a comment or description (file-context.ts), with Previous and Next
// stepping through the list. `FileViewerProvider` owns it and mounts the dialog only while a file is open, so
// the closed page pays nothing for it. It also tells the renderer which attachments are shown: those of this
// workspace that are not waiting out an Undo window.
import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText, X } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { Attachment } from "@filigree/domain";
import { byCreated, isRemovalPending } from "@/components/issues/attachments";
import { arrivingFiles, FileContext, type FileResolver } from "@/components/issues/file-context";
import { fileUrl, formatBytes } from "@/components/issues/file-references";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

export const FileViewerProvider = observer(function FileViewerProvider({ issue, children }: { issue: IssueView; children: ReactNode }) {
  const { workspace, store } = useWorkspace();
  const [openId, setOpenId] = useState<string | null>(null);
  const opener = useRef<Element | null>(null);

  const fileOf = useCallback(
    (workspaceId: string, attachmentId: string): Attachment | undefined =>
      workspaceId === workspace.id && !isRemovalPending(attachmentId) ? store.attachments.get(attachmentId) : undefined,
    [workspace.id, store],
  );
  const resolver = useMemo<FileResolver>(
    () => ({
      fileOf,
      arriving: (workspaceId, id) => workspaceId === workspace.id && arrivingFiles.has(id) && !store.attachmentKnown(id),
      open: (id) => {
        opener.current = document.activeElement;
        setOpenId(id);
      },
    }),
    [fileOf, workspace.id, store],
  );

  const file = openId === null ? undefined : fileOf(workspace.id, openId);
  // A file that stops resolving while open (removed) closes the viewer for good: an Undo must not reopen it.
  const gone = openId !== null && file === undefined;
  useEffect(() => {
    if (gone) setOpenId(null);
  }, [gone]);
  return (
    <FileContext.Provider value={resolver}>
      {children}
      {file !== undefined && <Viewer issue={issue} file={file} onOpen={setOpenId} onClose={() => setOpenId(null)} opener={opener} />}
    </FileContext.Provider>
  );
});

const Viewer = observer(function Viewer({
  issue,
  file,
  onOpen,
  onClose,
  opener,
}: {
  issue: IssueView;
  file: Attachment;
  onOpen: (id: string) => void;
  onClose: () => void;
  opener: { current: Element | null };
}) {
  const { workspace, store } = useWorkspace();
  const list = store
    .attachmentsOf(issue.id)
    .filter((a) => !isRemovalPending(a.id))
    .sort(byCreated);
  const at = list.findIndex((a) => a.id === file.id);
  const previous = useRef<HTMLButtonElement>(null);
  const forward = useRef<HTMLButtonElement>(null);
  const step = (by: -1 | 1) => {
    const next = list[at + by];
    if (next === undefined) return;
    // The button that reaches an end is about to be disabled, and a disabled button drops focus to the page
    // behind the dialog. Hand focus to the other one, which the step has just enabled.
    const reachesEnd = by === 1 ? at + 1 === list.length - 1 : at - 1 === 0;
    if (reachesEnd && document.activeElement === (by === 1 ? forward : previous).current) (by === 1 ? previous : forward).current?.focus();
    onOpen(next.id);
  };
  const url = fileUrl(workspace.id, file.id);
  const uploader = store.members.get(file.uploaderId)?.name ?? "a former member";
  const image = file.contentType.startsWith("image/");
  const video = file.contentType.startsWith("video/");

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (at < 0 || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    // A video's own controls use the arrows to seek.
    if (e.target instanceof HTMLElement && e.target.tagName === "VIDEO") return;
    e.preventDefault();
    step(e.key === "ArrowLeft" ? -1 : 1);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        showCloseButton={false}
        onKeyDown={onKeyDown}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (opener.current instanceof HTMLElement && opener.current.isConnected) opener.current.focus();
        }}
        className="p-0 gap-0 sm:max-w-[min(72rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] motion-reduce:animate-none"
      >
        <div className="flex min-h-header flex-wrap items-center gap-x-2 gap-y-1 rounded-t-xl border-b bg-sheet px-4 py-2">
          <div className="flex min-w-0 basis-full flex-col gap-1 sm:flex-1 sm:basis-0">
            <DialogTitle className="truncate text-sm">{file.name}</DialogTitle>
            <DialogDescription className="truncate text-xs text-ink-2">{`${formatBytes(file.size)} \u00b7 ${uploader}`}</DialogDescription>
          </div>
          {at >= 0 && (
            <>
              <span className="mr-auto shrink-0 text-xs text-ink-2 tabular-nums sm:mr-0">{`${at + 1} of ${list.length}`}</span>
              <Button ref={previous} variant="ghost" size="icon-sm" aria-label="Previous file" disabled={at === 0} onClick={() => step(-1)}>
                <ChevronLeft />
              </Button>
              <Button ref={forward} variant="ghost" size="icon-sm" aria-label="Next file" disabled={at === list.length - 1} onClick={() => step(1)}>
                <ChevronRight />
              </Button>
            </>
          )}
          {/* Icon-only on a phone, so the row of 44px targets fits beside the counter. */}
          <Button variant="outline" size="sm" asChild className="max-sm:w-8 max-sm:px-0 max-sm:pointer-coarse:w-11">
            <a href={url} download={file.name} aria-label={`Download ${file.name}`}>
              <Download />
              <span className="max-sm:sr-only">Download</span>
            </a>
          </Button>
          <Button variant="ghost" size="icon-sm" asChild>
            <a href={url} target="_blank" rel="noopener" aria-label="Open in new tab">
              <ExternalLink />
            </a>
          </Button>
          <DialogClose asChild>
            <Button variant="ghost" size="icon-sm" aria-label="Close">
              <X />
            </Button>
          </DialogClose>
        </div>
        <div className="min-h-0 overflow-auto rounded-b-xl bg-group p-4">
          {image ? (
            <img key={file.id} src={url} alt={file.name} className="mx-auto max-h-[calc(100dvh-8rem)] max-w-full object-contain" />
          ) : video ? (
            <video key={file.id} src={url} controls autoPlay={false} className="mx-auto max-h-[calc(100dvh-8rem)] max-w-full" />
          ) : (
            <div className="mx-auto flex max-w-sm flex-col items-center gap-3 rounded-md border bg-field px-6 py-8 text-center">
              <FileText aria-hidden className="size-8 text-ink-2" />
              <p className="text-sm">Previews aren't available for this file.</p>
              <Button variant="outline" size="sm" asChild>
                <a href={url} download={file.name}>
                  <Download />
                  Download
                </a>
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
});
