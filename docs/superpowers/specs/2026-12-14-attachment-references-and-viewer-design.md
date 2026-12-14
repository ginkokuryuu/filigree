# Attachment references in comments, and the attachment viewer

Short design. Approved by the user on 2026-12-14, after Gate 2 testing on staging.

## Intent
- **References.** A bug report in a comment should carry its own screenshot. Today a file pasted into the comment box uploads to the issue's attachment list but leaves nothing in the comment, so readers can't tell which file the comment means.
- **Viewer.** Clicking an attachment opens it in a popup over the issue page instead of a new tab, so people don't lose their place.

## Goals
1. Pasting, dropping or attaching a file in the **comment box** uploads it to the issue as today and inserts a markdown reference at the caret. The **description editor** gets the same behaviour.
2. Posted comments and descriptions show referenced files:
   - an image inline, capped in height;
   - a video as a small player;
   - any other file (a PDF) as a named file chip.
   - A reference to a file that was removed from the issue, or that this client doesn't hold, shows a quiet "File removed" placeholder, never a broken image.
3. **The viewer** is a dialog that opens from:
   - the attachment list (the image or the name);
   - images and file chips in comments and the description.

   It shows the file fitted to the window, with name, size, uploader, Download and Open in new tab. ← and → step through the issue's shown attachments, and Esc closes it. A PDF, or any file the browser can't show, gets a file card with Download.

## Non-goals
- No server or protocol changes: same upload route, limits, caps and file headers. The Free-plan budgets are unchanged.
- No PDF preview. PDFs are served `content-disposition: attachment` under `sandbox` CSP, and that stays.
- No picker for referencing an existing attachment from the comment box (a later idea).
- Removing an attachment does not edit the comments that reference it.

## Anti-goals
- A comment that can be posted while its reference still says "Uploading", or that ends up pointing at nothing.
- Any image request to a third party (the markdown allowlist stays as strict as today).
- A viewer that breaks keyboard use or focus return, or ignores reduced motion.

## Constraints
- **Free plan is iron-clad.** Everything here is client-side, reusing `uploadAttachment`.
- **Reference syntax** is plain markdown:
  - images: `![name](/api/w/<ws>/files/<id>)`;
  - other files: `[name](/api/w/<ws>/files/<id>)`.

  The markdown renderer already keeps attachment `src` values (`ATTACHMENT_SRC`). Link `href`s must also accept this deployment's attachment path. The renderer looks the id up in the store, so the shown form follows the attachment's real content type, not the syntax.
- **While uploading,** the inserted text is `![Uploading <name>…]()`. On success it is replaced by the real reference. On failure it is removed and the existing error toast shows. Comment/Save stays disabled while any upload from that box is in flight.
- **Pastes in the box:**
  - A paste that holds files is handled by the box and stops there. The issue-wide drop zone must not upload it a second time.
  - A clipboard that holds text as well pastes the text, as today.
  - A drop on the box goes to the box; a drop elsewhere on the issue still only attaches.
- Viewers (role) never see an upload affordance in the box.
- **Look:** DESIGN.md (Survey Sheet, light and dark). The dialog uses the existing `components/ui/dialog.tsx`, and follows the impeccable craft floor and WCAG 2.2 AA (focus trap and return, accessible names, 24px targets).

## Approaches considered
1. **Markdown reference inserted by the composer, resolved at render (chosen).**
   - No server work, and it works with any client that writes markdown (agents in Phase 3).
   - It degrades to a link anywhere else.
2. **A structured `attachmentIds` field on comments.**
   - Needs schema, protocol and op changes, and a server write budget.
   - Agents would need to learn it.
   - It gains little over parsing the ids out of markdown.
3. **Comment-scoped attachments (separate from the issue's list).**
   - The user said the file going to the issue's list is right, so this works against the request.

## Left to the builder
- How the composer and the description editor share the upload-and-insert code.
- Viewer layout details within DESIGN.md tokens; whether arrows wrap.
- Test split (unit for the reference insert/replace and the renderer; e2e for paste → posted comment shows the image, and the viewer's open, step and close).
