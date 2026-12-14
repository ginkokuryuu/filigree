// Files into a text box: a paste, a drop or the Attach button puts an `Uploading` line in the text at the
// caret, uploads the file to the issue, and swaps the line for the file's reference (file-references.ts).
// The box's text may change while a file uploads, so every change is a functional update that finds its
// own placeholder: a placeholder the user deleted or edited is simply not found, and nothing is inserted.
import { ATTACHMENT_TYPES } from "@filigree/domain";
import { Paperclip } from "lucide-react";
import { runInAction, when } from "mobx";
import { useEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode, type RefObject } from "react";
import { toast } from "sonner";
import { arrivingFiles } from "@/components/issues/file-context";
import { insertBlock, referenceFor, replaceFirst, uploadingPlaceholder } from "@/components/issues/file-references";
import { useCanEdit } from "@/components/issues/pickers";
import { Button } from "@/components/ui/button";
import { attachmentsOn } from "@/lib/session";
import { uploadAttachment } from "@/lib/upload";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";

const hasFiles = (types: readonly string[] | DOMStringList | undefined) => types !== undefined && Array.from(types).includes("Files");

export interface FileInsert {
  /** `attachmentsOn()` and the user may edit issues. */
  enabled: boolean;
  /** Uploads from this box still in flight. */
  uploading: number;
  add: (files: readonly File[]) => void;
  /** Spread on the box's wrapper. */
  zoneProps: {
    "data-file-insert": "";
    onPaste: (e: ClipboardEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: (e: DragEvent) => void;
    onDrop: (e: DragEvent) => void;
  };
  /** Files are over the box: its field shows a water border. */
  dragging: boolean;
  attachButton: ReactNode;
}

export function useFileInsert({
  issue,
  field,
  edit,
  label,
}: {
  issue: IssueView;
  /** The hidden file input's name, e.g. "Attach files to the comment". */
  label: string;
  field: RefObject<HTMLTextAreaElement | null>;
  /** Applies a change to the box's current text (a functional update: uploads finish later). */
  edit: (change: (text: string) => string) => void;
}): FileInsert {
  const { workspace, store } = useWorkspace();
  const canEdit = useCanEdit();
  const enabled = attachmentsOn() && canEdit;
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const controllers = useRef(new Set<AbortController>());
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const open = controllers.current;
    return () => {
      for (const c of open) c.abort();
    };
  }, []);

  const add = (files: readonly File[]) => {
    if (!enabled || files.length === 0) return;
    const box = field.current;
    const at = { start: box?.selectionStart ?? Infinity, end: box?.selectionEnd ?? Infinity };
    const placeholders = files.map((f) => uploadingPlaceholder(f.name));
    // One pure update for the whole batch: each block lands after the one before it.
    let caret = 0;
    edit((text) => {
      let current = text;
      let start = Math.min(at.start, text.length);
      let end = Math.min(at.end, text.length);
      for (const p of placeholders) {
        const next = insertBlock(current, start, end, p);
        current = next.text;
        start = end = next.caret;
      }
      caret = start;
      return current;
    });
    requestAnimationFrame(() => {
      box?.focus();
      box?.setSelectionRange(caret, caret);
    });
    files.forEach((file, i) => {
      const placeholder = placeholders[i]!;
      const controller = new AbortController();
      controllers.current.add(controller);
      setUploading((n) => n + 1);
      void uploadAttachment(workspace.id, issue.id, file, controller.signal).then((result) => {
        controllers.current.delete(controller);
        if (controller.signal.aborted) return;
        setUploading((n) => n - 1);
        if (result.ok) {
          // The row arrives over the socket a moment later: until it does, a reference to it reads as loading.
          const id = result.value.id;
          runInAction(() => arrivingFiles.add(id));
          // A row that never arrives stops reading as loading after a minute, and then as removed.
          const done = () => runInAction(() => arrivingFiles.delete(id));
          when(() => store.attachmentKnown(id), done, { timeout: 60_000, onError: done });
          const reference = referenceFor(workspace.id, result.value);
          edit((text) => replaceFirst(text, placeholder, reference));
        } else {
          edit((text) => replaceFirst(text, placeholder, ""));
          if (result.message !== null) toast.error(result.message);
        }
      });
    });
  };

  const zoneProps: FileInsert["zoneProps"] = {
    "data-file-insert": "",
    onPaste: (e) => {
      if (!enabled) return;
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length === 0 || Array.from(e.clipboardData?.types ?? []).includes("text/plain")) return;
      e.preventDefault();
      add(files);
    },
    onDragOver: (e) => {
      if (!enabled || !hasFiles(e.dataTransfer.types)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setDragging(true);
    },
    onDragLeave: (e) => {
      if (!enabled) return;
      // Moving onto a child of the box is not leaving it.
      if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
      setDragging(false);
    },
    onDrop: (e) => {
      if (!enabled || !hasFiles(e.dataTransfer.types)) return;
      e.preventDefault();
      setDragging(false);
      add([...e.dataTransfer.files]);
    },
  };

  const attachButton = enabled ? (
    <>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Attach files"
        className="text-ink-2 hover:text-ink"
        onClick={() => input.current?.click()}
      >
        <Paperclip />
      </Button>
      <input
        ref={input}
        type="file"
        multiple
        accept={ATTACHMENT_TYPES.join(",")}
        aria-label={label}
        aria-hidden
        className="sr-only"
        tabIndex={-1}
        onChange={(e) => {
          const files = [...(e.target.files ?? [])];
          e.target.value = "";
          add(files);
        }}
      />
    </>
  ) : null;

  return { enabled, uploading, add, zoneProps, dragging, attachButton };
}
