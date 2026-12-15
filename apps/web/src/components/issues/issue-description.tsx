// The issue's description (layout spec §5): markdown, edited in place. Read, it is the rendered markdown;
// a click on it (not on a link, and not the end of a text selection) or the Edit button opens the source in
// a field. Ctrl/⌘ Enter saves, Escape cancels. A viewer gets the text alone. A description the server has
// not confirmed yet carries the `unconfirmed` underline.
import { ISSUE_TEXT_MAX_BYTES, issueTextError } from "@filigree/domain";
import { Pencil } from "lucide-react";
import type { MouseEvent } from "react";
import { useId, useRef, useState } from "react";
import { useFileInsert } from "@/components/issues/use-file-insert";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { Markdown } from "./markdown";

/** A ceiling on what the field takes: no description holds more characters than the issue's byte cap. */
const DESCRIPTION_MAX = ISSUE_TEXT_MAX_BYTES;

/** Whether a click on rendered text means "edit": not on a link or a control, and not a selection made by dragging. */
export function clickMeansEdit(e: MouseEvent): boolean {
  if ((e.target as Element).closest("a, button, input, video, summary")) return false;
  const selection = window.getSelection();
  return selection === null || selection.isCollapsed;
}

export function IssueDescription({
  issue,
  description,
  pending,
  editable,
  onSave,
}: {
  issue: IssueView;
  description: string;
  pending: boolean;
  /** False for a viewer: the text only, with no way in to edit and no hover cue. */
  editable: boolean;
  onSave: (d: string) => void;
}) {
  const { store } = useWorkspace();
  const [draft, setDraft] = useState<string | null>(null);
  const hintId = useId();
  const errorId = useId();
  // The full-text index's cap on the issue's text (`ISSUE_TEXT_MAX_BYTES`, with the title): said under the field, and
  // Save waits, so the draft is never sent to be refused.
  const tooLong = draft === null ? null : issueTextError(issue.title, draft);
  const field = useRef<HTMLTextAreaElement>(null);
  const files = useFileInsert({ issue, field, label: "Attach files to the description", edit: (change) => setDraft((d) => (d === null ? d : change(d))) });
  const uploading = files.uploading;
  const save = () => {
    if (uploading > 0 || tooLong !== null) return;
    if (draft !== null && draft !== description) onSave(draft);
    setDraft(null);
  };

  if (draft !== null) {
    return (
      <div className="flex flex-col gap-2">
        <div {...files.zoneProps}>
        <Textarea
          ref={field}
          aria-label="Description"
          aria-describedby={tooLong === null ? hintId : `${errorId} ${hintId}`}
          aria-invalid={tooLong !== null}
          autoFocus
          value={draft}
          maxLength={DESCRIPTION_MAX}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
              e.preventDefault();
              save();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setDraft(null);
            }
          }}
          className={cn("min-h-40 leading-relaxed md:text-base", files.dragging && "border-water")}
        />
        </div>
        <p id={errorId} role="alert" className="text-sm text-destructive empty:hidden">
          {tooLong}
        </p>
        <div className="flex items-center justify-between gap-2">
          {files.attachButton}
          <span id={hintId} className="min-w-0 text-xs text-ink-2">
            {files.enabled ? "Markdown. Paste a file to attach it. Ctrl+Enter saves, Esc cancels." : "Markdown. Ctrl+Enter saves, Esc cancels."}
          </span>
          {/* Always rendered, so a screen reader announces the text when it changes. */}
          <span role="status" className="mr-auto min-w-0 text-xs text-ink-2">
            {uploading > 0 ? `Uploading ${uploading === 1 ? "1 file" : `${uploading} files`}…` : ""}
          </span>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" onClick={() => setDraft(null)}>
              Cancel
            </Button>
            <Button size="sm" disabled={uploading > 0 || tooLong !== null} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      </div>
    );
  }

  if (!editable) {
    return description.trim() === "" ? null : <Markdown source={description} members={store.members} className={cn(pending && "unconfirmed")} />;
  }

  if (description.trim() === "") {
    return (
      <button
        type="button"
        onClick={() => setDraft(description)}
        className="-mx-2 min-h-16 w-[calc(100%+1rem)] rounded-md px-2 py-1.5 text-left text-base text-ink-2 outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:outline-ring"
      >
        Add a description…
      </button>
    );
  }

  return (
    <div className="group/description relative -mx-2 rounded-md px-2 py-1.5 transition-colors hover:bg-hover">
      {/* The click target for a pointer; the Edit button is the way in for a keyboard. */}
      <div role="presentation" onClick={(e) => clickMeansEdit(e) && setDraft(description)} className="cursor-text">
        <Markdown source={description} members={store.members} className={cn(pending && "unconfirmed")} />
      </div>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Edit description"
        onClick={() => setDraft(description)}
        className="absolute top-1 right-1 opacity-0 group-hover/description:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100"
      >
        <Pencil />
      </Button>
    </div>
  );
}
