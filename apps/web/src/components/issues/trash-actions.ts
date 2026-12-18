// Delete, restore and archive one issue (Task 3.8), with the Undo toast of layout §6 ("Moved WEB-7 to Trash ·
// Undo"). Unlike an attachment's removal, which waits out its toast before it is sent (attachments.tsx), these are
// sent at once and Undo sends the opposite op (`issue.restore`, or the archive op with `archived: false`): nothing
// is pending, so a sign-out or a closed tab inside the toast's window loses nothing.
import type { Op, TxId } from "@filigree/sync";
import { toast } from "sonner";
import { undoToast } from "@/lib/undo";

type Client = { mutate(ops: Op[], options?: { projectId?: string | undefined }): TxId };
type IssueRef = { id: string; projectId?: string };

/** Sends `ops` as one transaction; a failure to send (an issue no longer in the store) is a toast. */
function send(client: Client, ops: Op[], failure: string, projectId?: string): boolean {
  try {
    client.mutate(ops, projectId === undefined ? undefined : { projectId });
    return true;
  } catch (e) {
    toast.error(`${failure}: ${e instanceof Error ? e.message : String(e)}`);
    return false;
  }
}

/** Moves the issue to the Trash, with Undo. `key` names it in the toast. */
export function deleteIssue(client: Client, issue: IssueRef, key: string): void {
  if (!send(client, [{ kind: "issue.delete", issueId: issue.id }], `${key} couldn't be moved to Trash`, issue.projectId)) return;
  undoToast(`Moved ${key} to Trash`, () => void restoreIssue(client, issue, key));
}

/** Brings the issue back from the Trash, with its key. Returns whether it was sent. */
export function restoreIssue(client: Client, issue: IssueRef, key: string): boolean {
  return send(client, [{ kind: "issue.restore", issueId: issue.id }], `${key} couldn't be restored`, issue.projectId);
}

/** Archives (`archived`) or unarchives the issue; archiving offers Undo. */
export function archiveIssue(client: Client, issue: IssueRef, key: string, archived: boolean): void {
  const op = (value: boolean): Op => ({ kind: "issue.archive", issueId: issue.id, archived: value });
  if (!send(client, [op(archived)], `${key} couldn't be ${archived ? "archived" : "unarchived"}`, issue.projectId)) return;
  if (!archived) return;
  undoToast(`Archived ${key}`, () => void send(client, [op(false)], `${key} couldn't be unarchived`, issue.projectId));
}
