// "Include archived" (Task 3.7; server search, Task 3.6): the list filters the local store, which leaves archived
// issues out (Task 3.8), so their matches come from the server and show in a band under the list. Asked once typing
// pauses, with the page's own scope added (a project's list adds `project:KEY`, My issues `assignee: me`), and only
// the archived ones are shown: the live ones are already in the list. Server search refuses queries over its own
// caps (SERVER_SEARCH_MAX_TERMS, SERVER_SEARCH_MAX_COSTLY_CLAUSES) with a parse-error-shaped 400: its message shows
// here, in place of the results, and the list above stays as it is.
import { mkAnd, parseQuery, serialize, type QueryNode } from "@filigree/query";
import { EXPECTED_USER_HEADER, PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";
import { observer } from "mobx-react-lite";
import { useEffect, useState } from "react";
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
  | { kind: "ok"; issues: ServerIssue[]; more: boolean }
  | { kind: "refused"; message: string };

/** The query the server runs: the page's scope AND the bar's query. Null while the bar's query does not parse. */
export function serverQuery(query: string, scope: { project: string } | { assignee: "me" } | null): string | null {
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

async function search(workspaceId: string, userId: string, q: string, signal: AbortSignal): Promise<Answer> {
  const res = await fetch(`/api/w/${encodeURIComponent(workspaceId)}/search?q=${encodeURIComponent(q)}`, {
    signal,
    headers: { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), [EXPECTED_USER_HEADER]: userId },
  });
  const body = (await res.json().catch(() => null)) as { issues?: ServerIssue[]; nextCursor?: string | null; error?: unknown } | null;
  if (res.ok && body?.issues !== undefined) return { kind: "ok", issues: body.issues, more: body.nextCursor != null };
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
  shownIds,
}: {
  query: string;
  scope: { project: string } | { assignee: "me" } | null;
  /** The issues the list already shows (live ones): left out here. */
  shownIds: readonly IssueView[];
}) {
  const { workspace, user, store } = useWorkspace();
  const q = serverQuery(query, scope);
  const [answer, setAnswer] = useState<Answer>({ kind: "idle" });
  useEffect(() => {
    if (q === null) {
      setAnswer({ kind: "idle" });
      return;
    }
    const abort = new AbortController();
    setAnswer({ kind: "loading" });
    const timer = setTimeout(() => {
      search(workspace.id, user.id, q, abort.signal).then(setAnswer, () => {
        if (!abort.signal.aborted) setAnswer({ kind: "refused", message: UNREACHABLE });
      });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      abort.abort();
    };
  }, [q, workspace.id, user.id]);

  const shown = new Set(shownIds.map((i) => i.id));
  const archived =
    answer.kind === "ok"
      ? answer.issues.filter((i) => !shown.has(i.id) && (i.archivedAt !== null || store.projects.get(i.projectId)?.archivedAt != null))
      : [];
  return (
    <section aria-label="Archived matches" className="flex max-h-56 shrink-0 flex-col border-t bg-sheet">
      <h2 className="caps flex h-group shrink-0 items-center gap-2 bg-group px-4">
        Archived
        {answer.kind === "ok" && <span className="text-xs font-bold tracking-normal text-ink tabular-nums">{archived.length}{answer.more ? "+" : ""}</span>}
      </h2>
      <div className="min-h-0 overflow-y-auto">
        {q === null ? (
          <p className="px-4 py-2 text-sm text-ink-2">Fix the query above to search archived issues.</p>
        ) : answer.kind === "refused" ? (
          <p role="status" className="px-4 py-2 text-sm text-destructive">
            {answer.message}
          </p>
        ) : answer.kind === "ok" ? (
          archived.length === 0 ? (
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
            </ul>
          )
        ) : (
          <p className="px-4 py-2 text-sm text-ink-2">Searching archived issues…</p>
        )}
      </div>
    </section>
  );
});
