import type { Attachment } from "@filigree/domain";
import { createContext } from "react";

/** What the markdown renderer needs to show an attachment reference and open it. */
export interface FileResolver {
  /** The shown attachment behind a reference, or undefined (unknown, removed, pending removal, other workspace). */
  fileOf(workspaceId: string, attachmentId: string): Attachment | undefined;
  /** Opens the viewer on it. */
  open(attachmentId: string): void;
}

/** Null outside an issue page (static renders, tests): references then render as plain images and links. */
export const FileContext = createContext<FileResolver | null>(null);
