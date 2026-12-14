// "Include archived" (Task 3.7; server search, Task 3.6): the list filters the local store, which leaves archived
// issues out (Task 3.8), so their matches come from the server and show in a band under the list. Asked once typing
// pauses, with the page's own scope added (a project's list adds `project:KEY`, My issues `assignee: me`), and with
// `archived=only` (fix round 1, I1), so the server pages through archived matches only: a broad query's live matches
// never fill the page first. "Show more" follows the cursor. The query goes exactly as typed (the list's
// word-being-typed prefix is the list's own). Server search refuses queries over its own caps
// (SERVER_SEARCH_MAX_TERMS, SERVER_SEARCH_MAX_COSTLY_CLAUSES) with a parse-error-shaped 400: its message shows here, in
// place of the results, and the list above stays as it is.
import { mkAnd, parseQuery, serialize, type QueryNode } from "@filigree/query";
import { EXPECTED_USER_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";
import { observer } from "mobx-react-lite";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/lib/workspace-runtime";
import type { IssueView } from "@/store/workspace-store";
import { IssueLink } from "./issue-row";

const UNREACHABLE = "Archived issues couldn't be searched just now. Check your connection, then try again.";

/** How long typing must pause before the server is asked. */
const DEBOUNCE_MS = 300;

type ServerIssue = IssueView & { key: string };
type Answer =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ok"; issues: ServerIssue[]; next: string | null; loadingMore: boolean }
  | { kind: "refused"; message: string };

export type ArchivedScope = { project: string } | { assignee: "me" } | null;

/** The query the server runs: the page's scope AND the bar's query, as typed. Null while the bar's query does not parse. */
export function serverQuery(query: string, scope: ArchivedScope): string | null {
  const parsed = parseQuery(query);
  if (!parsed.ok) return null;
  if (scope === null) return query;
  const field: QueryNode =
    "project" in scope
      ? { kind: "field", field: "project", op: ":", values: [{ kind: "text", value: scope.project }] }
      : { kind: "field", field: "assignee", op: ":", values: [{ kind: "me" }] };
  const empty = parsed.ast.kind === "and" && parsed.ast.children.length === 0;
  return serialize(empty ? field : mkAnd([field, parsed.ast]));
}

/** The `/search` URL for one page of archived matches. */
export function archivedSearchUrl(workspaceId: string, q: string, cursor: string | null): string {
  const params = new URLSearchParams({ q, archived: "only" });
  if (cursor !== null) params.set("cursor", cursor);
  return `/api/w/${encodeURIComponent(workspaceId)}/search?${params.toString()}`;
}

type Page = { kind: "ok"; issues: ServerIssue[]; next: string | null } | { kind: "refused"; message: string };

async function search(workspaceId: string, userId: string, q: string, cursor: string | null, signal: AbortSignal): Promise<Page> {
  const res = await fetch(archivedSearchUrl(workspaceId, q, cursor), {
    signal,
    headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), [EXPECTED_USER_HEADER]: userId },
  });
  const body = (await res.json().catch(() => null)) as { issues?: ServerIssue[]; nextCursor?: string | null; error?: unknown } | null;
  if (res.ok && body?.issues !== undefined) return { kind: "ok", issues: body.issues, next: body.nextCursor ?? null };
  const error = body?.error;
  if (typeof error === "object" && error !== null && typeof (error as { message?: unknown }).message === "string") {
    return { kind: "refused", message: (error as { message: string }).message };
  }
  if (error === "index_building") return { kind: "refused", message: "Archived issues are still being indexed for search. Try again in a minute." };
  return { kind: "refused", message: UNREACHABLE };
}

export const ArchivedResults = observer(function ArchivedResults({
  query,
  scope,
  liveIds,
}: {
  query: string;
  scope: ArchivedScope;
  /** The issues the list already shows (an archived project's own page lists its issues): not repeated here. */
  liveIds: ReadonlySet<string>;
}) {
  const { workspace, user } = useWorkspace();
  const q = serverQuery(query, scope);
  const [answer, setAnswer] = useState<Answer>({ kind: "idle" });
  /** The current query's fetches (a new query aborts them). */
  const abort = useRef(new AbortController());
  useEffect(() => {
    if (q === null) {
      setAnswer({ kind: "idle" });
      return;
    }
    const controller = new AbortController();
    abort.current = controller;
    setAnswer({ kind: "loading" });
    const timer = setTimeout(() => {
      search(workspace.id, user.id, q, null, controller.signal).then(
        (page) => setAnswer(page.kind === "ok" ? { ...page, loadingMore: false } : page),
        () => {
          if (!controller.signal.aborted) setAnswer({ kind: "refused", message: UNREACHABLE });
        },
      );
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [q, workspace.id, user.id]);

  const more = () => {
    if (answer.kind !== "ok" || answer.next === null || q === null) return;
    const controller = abort.current;
    setAnswer({ ...answer, loadingMore: true });
    search(workspace.id, user.id, q, answer.next, controller.signal).then(
      (page) =>
        setAnswer((prev) =>
          prev.kind !== "ok" ? prev : page.kind === "ok" ? { kind: "ok", issues: [...prev.issues, ...page.issues], next: page.next, loadingMore: false } : page,
        ),
      () => {
        if (!controller.signal.aborted) setAnswer({ kind: "refused", message: UNREACHABLE });
      },
    );
  };

  const archived = answer.kind === "ok" ? answer.issues.filter((i) => !liveIds.has(i.id)) : [];
  return (
    <section aria-label="Archived matches" className="flex max-h-56 shrink-0 flex-col border-t bg-sheet">
      <h2 className="caps flex h-group shrink-0 items-center gap-2 bg-group px-4">
        Archived
        {answer.kind === "ok" && (
          <span className="text-xs font-bold tracking-normal text-ink tabular-nums">
            {archived.length}
            {answer.next !== null ? "+" : ""}
          </span>
        )}
      </h2>
      <div className="min-h-0 overflow-y-auto">
        {q === null ? (
          <p className="px-4 py-2 text-sm text-ink-2">Fix the query above to search archived issues.</p>
        ) : answer.kind === "refused" ? (
          <p role="status" className="px-4 py-2 text-sm text-destructive">
            {answer.message}
          </p>
        ) : answer.kind === "ok" ? (
          archived.length === 0 && answer.next === null ? (
            <p className="px-4 py-2 text-sm text-ink-2">No archived issues match.</p>
          ) : (
            <ul>
              {archived.map((issue) => (
                <li key={issue.id} className="border-b last:border-b-0">
                  <IssueLink
                    slug={workspace.slug}
                    issue={issue}
                    className="flex h-row items-center gap-3 px-4 text-sm outline-none hover:bg-hover focus-visible:bg-selected"
                  >
                    <span className="w-key shrink-0 key-ref text-xs text-ink-2">{issue.key}</span>
                    <span className="min-w-0 truncate">{issue.title}</span>
                  </IssueLink>
                </li>
              ))}
              {answer.next !== null && (
                <li className="px-4 py-1.5">
                  <Button variant="ghost" size="sm" disabled={answer.loadingMore} onClick={more}>
                    {answer.loadingMore ? "Loading more…" : "Show more"}
                  </Button>
                </li>
              )}
            </ul>
          )
        ) : (
          <p className="px-4 py-2 text-sm text-ink-2">Searching archived issues…</p>
        )}
      </div>
    </section>
  );
});
