import type { Attachment } from "@filigree/domain";
import { observable } from "mobx";
import { createContext } from "react";

/** What the markdown renderer needs to show an attachment reference and open it. */
export interface FileResolver {
  /** The shown attachment behind a reference, or undefined (unknown, removed, pending removal, other workspace). */
  fileOf(workspaceId: string, attachmentId: string): Attachment | undefined;
  /** Whether this client just uploaded it and the store has not received its row yet (shown as loading, not removed). */
  arriving(workspaceId: string, attachmentId: string): boolean;
  /** Opens the viewer on it. */
  open(attachmentId: string): void;
}

/** Null outside an issue page (static renders, tests): references then render as plain images and links. */
export const FileContext = createContext<FileResolver | null>(null);

/** Ids this client just uploaded into a text box, until the store holds their rows. Observable. */
export const arrivingFiles = observable.set<string>([], { deep: false });
