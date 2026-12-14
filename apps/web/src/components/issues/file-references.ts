// How a comment or description points at an issue's attachment: plain markdown aimed at the Worker's file
// route, so the text stays readable anywhere and the renderer decides how to show it (file-context.ts).
import type { Attachment } from "@filigree/domain";
import type { MouseEvent } from "react";

const FILE_URL = /^\/api\/w\/([^/?#]+)\/files\/([^/?#]+)$/;

/** `2.4 MB`, `830 KB`, `12 bytes`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** The route that serves an attachment's bytes. */
export function fileUrl(workspaceId: string, attachmentId: string): string {
  return `/api/w/${encodeURIComponent(workspaceId)}/files/${encodeURIComponent(attachmentId)}`;
}

/** The workspace and attachment a file route names, or null for any other URL. */
export function parseFileUrl(url: string): { workspaceId: string; attachmentId: string } | null {
  const m = FILE_URL.exec(url);
  if (m === null) return null;
  try {
    return { workspaceId: decodeURIComponent(m[1]!), attachmentId: decodeURIComponent(m[2]!) };
  } catch {
    return null;
  }
}

/** `name` as markdown link or image text: `\`, `[` and `]` escaped, line breaks a space. */
function escapeLabel(name: string): string {
  return name.replace(/[\\[\]]/g, "\\$&").replace(/\r\n|[\r\n]/g, " ");
}

/** The markdown that references `a`: an image for an image, a link for anything else. */
export function referenceFor(workspaceId: string, a: Pick<Attachment, "id" | "name" | "contentType">): string {
  return `${a.contentType.startsWith("image/") ? "!" : ""}[${escapeLabel(a.name)}](${fileUrl(workspaceId, a.id)})`;
}

/** The line shown while a file uploads. Its empty target is no image, so the renderer shows its alt text as plain text. */
export function uploadingPlaceholder(name: string): string {
  return `![Uploading ${escapeLabel(name)}\u2026]()`;
}

/**
 * `text` with `[start, end)` replaced by `block` on a line of its own, and the caret just after the block and
 * its line break.
 */
export function insertBlock(text: string, start: number, end: number, block: string): { text: string; caret: number } {
  const before = text.slice(0, start);
  const after = text.slice(end);
  const lead = before === "" || before.endsWith("\n") ? "" : "\n";
  const trail = after.startsWith("\n") ? "" : "\n";
  return { text: `${before}${lead}${block}${trail}${after}`, caret: before.length + lead.length + block.length + 1 };
}

/** `text` with the first `find` replaced; an empty replacement also takes the line break that follows. */
export function replaceFirst(text: string, find: string, replacement: string): string {
  const at = text.indexOf(find);
  if (at < 0) return text;
  let end = at + find.length;
  if (replacement === "" && text[end] === "\n") end += 1;
  return `${text.slice(0, at)}${replacement}${text.slice(end)}`;
}

/** A plain primary click opens the viewer; a modified one keeps the browser's own behaviour (new tab, download). */
export function openOnClick(open: () => void) {
  return (e: MouseEvent) => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    open();
  };
}
