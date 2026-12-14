# Attachment References and Viewer Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Files pasted, dropped or attached in the comment box (and the description editor) land on the issue *and* are referenced in the text. Clicking a file anywhere on the issue opens it in a popup.

**Architecture:**
- **References** are plain markdown pointing at `/api/w/<ws>/files/<id>`.
- The **renderer** resolves each reference against the local store through a React context, so the shown form follows the attachment's real type and state.
- The **composer** inserts an `Uploading` placeholder, then swaps it for the reference when `uploadAttachment` returns.
- The **viewer** is a Radix dialog owned by a provider around `IssueDetail`. It mounts only while open.

**Tech Stack:** React 19, MobX, react-markdown, Radix Dialog (`components/ui/dialog.tsx`), Tailwind v4, Vitest (jsdom), Playwright.

**Spec:** `docs/superpowers/specs/2026-12-14-attachment-references-and-viewer-design.md`

## Global Constraints
- **Free plan is iron-clad.** No worker, protocol, schema or file-header change. Everything is client-side.
- **Reference syntax:**
  - images: `![name](/api/w/<ws>/files/<id>)`;
  - any other file: `[name](/api/w/<ws>/files/<id>)`.
  - In `name`, `\`, `[` and `]` are backslash-escaped, and line breaks become a space.
- **Uploading placeholder:** `![Uploading <name>…]()` (`…` is U+2026), inserted on its own line.
- **Unresolvable or removed references** (unknown id, removed, pending removal, or another workspace's path) render the text `File removed` and never request the file.
- **Comment and Save** are disabled while any upload from that box is in flight. Ctrl/⌘ Enter does nothing then.
- **Upload controls** in a box appear only when `attachmentsOn() && useCanEdit()`.
- **The viewer is never mounted while closed.** The issue page's first-frame perf gate must stay green.
- **Look:** follow `DESIGN.md` (Survey Sheet tokens, light and dark), the impeccable craft floor and WCAG 2.2 AA:
  - visible focus;
  - every icon-only button has an `aria-label`;
  - in-row targets ≥ 24px;
  - animations off under `prefers-reduced-motion`;
  - sentence-case dialog headings.
- **Source text:** no raw control or format characters (`scripts/source-text.test.ts`). Write `…` as `\u2026` in TS strings.
- **Commits:** one per task, staged by explicit path, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus
1. **Two files with the same name pasted together.** Each `Uploading` placeholder becomes a reference and none is left behind (Task 3, test `same-named uploads both resolve`).
2. **The placeholder is deleted or edited before its upload ends.** Nothing is inserted, nothing crashes, and the file still joins the issue's list (Task 3, test `a removed placeholder inserts nothing`).
3. **A refused upload (over 10 MB or wrong type).** The placeholder goes, the existing toast shows, and the rest of the draft is untouched (Task 3, test `a refused upload removes its placeholder`).
4. **A referenced file is removed from the issue.** Both browsers show `File removed` in the comment, with no `<img>` for it (Task 2, e2e `removed file reads File removed`).
5. **A paste in the comment box uploads exactly once,** not also through the issue-wide drop zone (Task 3, e2e `paste into the comment uploads once`).

---

### Task 1: Reference helpers and the renderer

**Files:**
- Create: `apps/web/src/components/issues/file-references.ts`
- Create: `apps/web/src/components/issues/file-references.test.ts`
- Create: `apps/web/src/components/issues/file-context.ts`
- Modify: `apps/web/src/components/issues/markdown.tsx`
- Test: `apps/web/src/components/issues/markdown.test.tsx`

**Interfaces:**
- Produces, in `file-references.ts`:
  - `fileUrl(workspaceId: string, attachmentId: string): string` returns `/api/w/${enc(ws)}/files/${enc(id)}`.
  - `parseFileUrl(url: string): { workspaceId: string; attachmentId: string } | null` (decodes; null for anything else).
  - `referenceFor(workspaceId: string, a: Pick<Attachment, "id" | "name" | "contentType">): string`.
  - `uploadingPlaceholder(name: string): string`.
  - `insertBlock(text: string, start: number, end: number, block: string): { text: string; caret: number }` replaces `[start, end)` with `block` on its own line: it adds `\n` before unless at text start or after `\n`, and `\n` after unless the next char is `\n`. `caret` is just after the inserted block and its trailing `\n`.
  - `replaceFirst(text: string, find: string, replacement: string): string` returns `text` unchanged when `find` is absent. When `replacement` is `""`, it also removes one `\n` that directly follows `find`.
- Produces, in `file-context.ts`: `FileContext = createContext<FileResolver | null>(null)` with
  ```ts
  interface FileResolver {
    /** The shown attachment behind a reference, or undefined (unknown, removed, pending removal, other workspace). */
    fileOf(workspaceId: string, attachmentId: string): Attachment | undefined;
    /** Opens the viewer on it. */
    open(attachmentId: string): void;
  }
  ```
- `markdown.tsx` behaviour:
  - `allowedUrl` keeps an `href` that `parseFileUrl` accepts.
  - `img` and `a` with a file URL render `<FileEmbed workspaceId attachmentId label={alt|children} />`, an `observer`.
  - **No `FileContext`** (static renders, tests): images keep today's `<img>`, and file links render as plain `<a href>`.
  - **With a context**, `FileEmbed` renders:
    - `fileOf` undefined: `<span className="file-missing">File removed</span>`;
    - image: `<a href={url} target="_blank" rel="noopener">` with an `<img alt={name} loading="lazy">` inside, max height 20rem (`max-h-80`);
    - video: `<video src controls preload="metadata" className="max-h-60">`;
    - any other file: `<a href={url}>` showing a FileText icon, the name and `formatBytes(size)`.
  - A plain primary click (button 0, no Ctrl/⌘/Shift/Alt) on any of those anchors calls `preventDefault()` and `open(id)`. A modified click keeps the browser's behaviour.

- [ ] **Step 1: Write failing tests in `file-references.test.ts`**
  - `referenceFor` gives `![shot.png](/api/w/ws1/files/a1)` for `image/png`, and `[spec.pdf](/api/w/ws1/files/a2)` for `application/pdf`.
  - The name `a]b[c\\d\ne` becomes `a\]b\[c\\\\d e`.
  - `parseFileUrl("/api/w/ws%201/files/a1")` gives `{ workspaceId: "ws 1", attachmentId: "a1" }`; it gives null for `https://x/api/w/a/files/b` and for `/api/w/a/files/b/c`.
  - `uploadingPlaceholder("x.png") === "![Uploading x.png\u2026]()"`.
  - `insertBlock("ab", 1, 1, "X")` gives `{ text: "a\nX\nb", caret: 4 }`.
  - `insertBlock("", 0, 0, "X")` gives `{ text: "X\n", caret: 2 }`.
  - `replaceFirst("P\nrest", "P", "")` gives `"rest"`.
  - `replaceFirst("q", "P", "R")` gives `"q"`.
- [ ] **Step 2: Write failing tests in `markdown.test.tsx`.** Render with a test `FileContext` whose `fileOf` returns `a1` (`image/png`) and `a2` (`application/pdf`), and `undefined` for `a3`:
  - `![shot](/api/w/ws1/files/a1)` renders an `img[alt="shot.png"]` inside an `a[href="/api/w/ws1/files/a1"]`.
  - `[spec](/api/w/ws1/files/a2)` renders a link containing `spec.pdf`.
  - `![gone](/api/w/ws1/files/a3)` renders the text `File removed` and no `img`.
  - Without a context, `[spec](/api/w/ws1/files/a2)` is still an `a` with that href. Today it is dropped, so this test fails first.
  - The existing inert-markup tests still pass.
- [ ] **Step 3: Run the tests and see them fail:** `pnpm --filter @filigree/web exec vitest run src/components/issues/file-references.test.ts src/components/issues/markdown.test.tsx`
- [ ] **Step 4: Implement** `file-references.ts`, `file-context.ts`, and the `markdown.tsx` changes as specified. Move `formatBytes` to `file-references.ts` and re-export it from `attachments.tsx` so current imports keep working. Add `.file-missing` to the markdown styles: `text-ink-2`, a dashed `border` box, `px-2 py-1`, `rounded-md`, `text-sm`.
- [ ] **Step 5: Run the tests and see them pass,** then run `pnpm typecheck`.
- [ ] **Step 6: Commit** `feat(web): markdown resolves attachment references`

### Task 2: The attachment viewer

**Files:**
- Create: `apps/web/src/components/issues/attachment-viewer.tsx`
- Create: `apps/web/src/components/issues/attachment-viewer.test.tsx`
- Modify: `apps/web/src/components/issues/attachments.tsx`
- Modify: `apps/web/src/routes/issue.$key.tsx`
- Test: `apps/web/e2e/issue-page.spec.ts`

**Interfaces:**
- Consumes: `FileContext` and `FileResolver`, plus `fileUrl` and `formatBytes` (Task 1).
- Produces:
  - `FileViewerProvider({ issue, children }: { issue: IssueView; children: ReactNode })`.
  - `attachments.tsx` exports `isRemovalPending(id: string): boolean`, an observable read of `pendingRemovals`, and `byCreated(a: Attachment, b: Attachment): number`, the list's existing sort.
- Behaviour:
  - **Provider.** It provides `FileResolver`:
    - `fileOf` returns `store.attachments.get(id)` only when the workspace id equals `workspace.id` and `!isRemovalPending(id)`.
    - `open(id)` records `document.activeElement` and sets `openId`.
  - **When the dialog renders.** Only while `openId !== null` and `fileOf` resolves it. If the file stops resolving while open (removed), the viewer closes.
  - **Dialog.** It extends `DialogContent` through `className`: `p-0 gap-0 sm:max-w-[min(72rem,calc(100vw-2rem))] max-h-[calc(100dvh-2rem)] grid-rows-[auto_minmax(0,1fr)] motion-reduce:animate-none`, with `showCloseButton={false}`.
  - **Header bar** (sheet surface, bottom border, 56px):
    - `DialogTitle` = the file name, truncated;
    - `DialogDescription` = `formatBytes(size) · uploader name`;
    - when the file is in the issue's list: the counter `n of m`, then `Previous file` / `Next file` icon buttons (ChevronLeft/ChevronRight), disabled at the ends with no wrap;
    - a `Download` link (`<a href download={name}>`);
    - an `Open in new tab` icon link (`target="_blank" rel="noopener"`);
    - a `Close` icon button.
  - **Body:**
    - image: `<img alt={name} className="mx-auto max-h-[calc(100dvh-8rem)] max-w-full object-contain">`;
    - video: `<video controls autoPlay={false}>`, same bounds;
    - anything else: a centred card with a FileText icon, the text `Previews aren't available for this file.` and a `Download` button-link.
  - **Keys.** ArrowLeft and ArrowRight on the content step the list, unless the event target is a `video`. Esc closes (Radix). The app's shortcut layer already ignores keys while a `[role=dialog]` is open.
  - **Focus.** `onCloseAutoFocus` prevents the default and refocuses the recorded element when it is still connected.
  - **Attachment list.** In `AttachmentItem`, the image anchor and the name link both open the viewer on a plain primary click (same rule as Task 1). The name link no longer sets `download`.
  - **Wiring.** `IssueDetail` wraps its content (header excluded is fine) in `FileViewerProvider`, so the Inbox pane gets it too.

- [ ] **Step 1: Write failing tests in `attachment-viewer.test.tsx`** (jsdom, the `WorkspaceRuntimeProvider` setup from `attachments.test.tsx`). The issue has attachments `a1` (png, created 1), `a2` (pdf, created 2) and `a3` (png, created 3):
  - `open("a2")` shows a dialog named `spec.pdf`, containing `Previews aren't available for this file.` and a `Download` link with `href` `/api/w/<ws>/files/a2`.
  - `ArrowRight` moves to `a3` (`img[alt="three.png"]`, counter `3 of 3`), and `Next file` is then disabled.
  - Removing `a3` from the store while it is open closes the dialog.
  - After Escape, focus is back on the element focused before `open`.
  - With no file open, `document.querySelector("[role=dialog]")` is null.
- [ ] **Step 2: Run** `pnpm --filter @filigree/web exec vitest run src/components/issues/attachment-viewer.test.tsx` and expect FAIL (module missing).
- [ ] **Step 3: Implement** `attachment-viewer.tsx`, the `attachments.tsx` exports and click handling, and the `IssueDetail` wrap.
- [ ] **Step 4: Run** the unit tests and see them PASS. Existing `attachments.test.tsx` must still pass.
- [ ] **Step 5: Add e2e tests to `issue-page.spec.ts`.** First scope the existing tests' `page.locator('input[type="file"]')` to `attachments(page).locator('input[type="file"]')`, since Task 3 adds a second file input.
  - `click an attachment opens the viewer`:
    - attach `safari.png`, click its image;
    - expect `getByRole("dialog", { name: "safari.png" })` to be visible and the URL unchanged;
    - after Escape, the dialog is gone and the page URL is still the issue's.
  - `removed file reads File removed`:
    - A comments `![safari](/api/w/<ws>/files/<id>)`. Read `<id>` from the attachment image's `src`; `<ws>` is `team.workspaceId`.
    - B sees the comment's image.
    - A removes the attachment and waits out Undo.
    - Both browsers show `File removed` in the comment card, with no `img` there.
- [ ] **Step 6: Run** `pnpm --filter @filigree/web e2e -- issue-page` and expect PASS, then `pnpm --filter @filigree/web e2e -- perf` and expect PASS (first-frame gate unchanged).
- [ ] **Step 7: Commit** `feat(web): attachments open in a viewer on the issue page`

### Task 3: Upload and insert from the comment box and the description editor

**Files:**
- Create: `apps/web/src/components/issues/use-file-insert.tsx`
- Create: `apps/web/src/components/issues/use-file-insert.test.tsx`
- Modify: `apps/web/src/components/issues/comment-composer.tsx`
- Modify: `apps/web/src/components/issues/issue-description.tsx`
- Modify: `apps/web/src/components/issues/attachments.tsx`
- Test: `apps/web/e2e/issue-page.spec.ts`

**Interfaces:**
- Consumes: `uploadAttachment` (`lib/upload.ts`), plus `referenceFor`, `uploadingPlaceholder`, `insertBlock` and `replaceFirst` (Task 1).
- Produces:
  ```ts
  function useFileInsert(opts: {
    issue: IssueView;
    field: RefObject<HTMLTextAreaElement | null>;
    /** Applies a change to the box's current text (a functional update: uploads finish later). */
    edit: (change: (text: string) => string) => void;
  }): {
    enabled: boolean;      // attachmentsOn() && useCanEdit()
    uploading: number;     // uploads from this box still in flight
    add(files: readonly File[]): void;
    zoneProps: { "data-file-insert": ""; onPaste; onDragOver; onDragLeave; onDrop }; // spread on the box's wrapper
    dragging: boolean;     // files are over the box: the field shows a water border
    attachButton: ReactNode; // ghost icon-sm button aria-label "Attach files" + hidden multiple <input type=file aria-label="Attach files to comment">
  }
  ```
- Behaviour:
  - **`add`.** Per file, it inserts `uploadingPlaceholder(name)` with `insertBlock` at the field's selection (end of the text when the field has none), moves the caret after it, then calls `uploadAttachment`:
    - on success: `replaceFirst(placeholder, referenceFor(workspace.id, attachment))`;
    - on failure: `replaceFirst(placeholder, "")` and `toast.error(message)` when the message is not null.
  - **Unmount** aborts every in-flight upload, the same as `useUploads`.
  - **Paste.** A paste whose clipboard has files and no `text/plain` calls `preventDefault()` and `add(files)`. With text, the browser pastes the text.
  - **Drop.** A drop with files calls `preventDefault()` and `add(files)`.
  - **When `enabled` is false,** `zoneProps` handlers do nothing and `attachButton` is null.
  - **Drop zone (`attachments.tsx`).** `onPaste` returns early when `e.target` is inside `[data-file-insert]`. `onDrop` resets the ring as today, then returns early without uploading when the target is inside `[data-file-insert]`.
  - **Comment box:**
    - it wraps the `Textarea` in `zoneProps`;
    - `submit` returns early while `uploading > 0`, and the `Comment` button is `disabled={empty || uploading > 0}`;
    - `attachButton` sits at the left of the footer row;
    - the hint reads `Markdown. Type @ to mention someone, or paste a file.` when enabled (today's text otherwise). While uploading it reads `Uploading N file(s)…`, in a `role="status"` span.
  - **Description editor.** Same wrapping, button and hint, with `Save` disabled and Ctrl/⌘ Enter ignored while uploading.

- [ ] **Step 1: Write failing tests in `use-file-insert.test.tsx`.** Use a harness component holding the text in state, with `uploadAttachment` mocked through `vi.mock("@/lib/upload")` and resolved by hand.
  - `inserts a placeholder then the reference`:
    - `add([png "shot.png"])` gives the text `![Uploading shot.png\u2026]()\n`;
    - resolving it `{ ok: true, value: { id: "a1", name: "shot.png", contentType: "image/png" } }` gives `![shot.png](/api/w/ws1/files/a1)\n`.
  - `same-named uploads both resolve`: two `shot.png` uploads resolved in reverse order leave two references and no `Uploading`.
  - `a removed placeholder inserts nothing`: the text is set to `"hello"` before resolving, and stays `"hello"` after.
  - `a refused upload removes its placeholder`: with `"before\n"` and the caret at the end, resolving `{ ok: false, message: "That file is over 10 MB. Choose a smaller one." }` gives `"before\n"`, and `toast.error` is called with that message.
  - `uploading counts in-flight files`: it is 2 after adding two and 1 after resolving one.
  - `disabled for a viewer`: `enabled` is false and `attachButton` is null.
- [ ] **Step 2: Run** `pnpm --filter @filigree/web exec vitest run src/components/issues/use-file-insert.test.tsx` and expect FAIL.
- [ ] **Step 3: Implement** the hook, the composer and description changes, and the drop-zone early returns.
- [ ] **Step 4: Run** the unit tests and see them PASS. `comment-composer.test.ts`, `attachments.test.tsx` and `markdown.test.tsx` must still pass.
- [ ] **Step 5: Add e2e tests to `issue-page.spec.ts`:**
  - `paste into the comment uploads once`:
    - count `POST **/attachments`;
    - dispatch a `paste` event on the comment field carrying a PNG `File` (build a `DataTransfer` in `page.evaluate`);
    - expect exactly 1 POST;
    - the field's value matches `/^!\[shot\.png\]\(\/api\/w\/[^/]+\/files\/[^)]+\)\n$/` once the upload ends;
    - the Comment button is disabled while the upload is in flight (route held until checked);
    - send it: the posted comment card in both browsers shows `img[alt="shot.png"]`, and the issue's Attachments list holds it once.
  - `attach files button in the comment box`: `setInputFiles` on the input labelled `Attach files to comment` inserts a reference.
- [ ] **Step 6: Run the full checks** from the repo root: `pnpm typecheck && pnpm lint && pnpm test && pnpm e2e`. All pass, including the perf gates.
- [ ] **Step 7: Run** `sh C:/Users/hohoh/.claude/skills/impeccable/scripts/impeccable detect --json apps/web/src` and expect `[]`.
- [ ] **Step 8: Commit** `feat(web): files pasted or dropped in a comment are referenced in it`
