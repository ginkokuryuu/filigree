// `/w/:slug/issues` (every issue the user can see, or one project's with `?project=KEY`) and
// `/w/:slug/my-issues` (the issues assigned to the user, across the visible projects): the list or the
// board (UI layout spec §2–§4), with the page header's filter box, Filter and Display menus and layout
// switch, the legend strip, and the bulk bar. Rendered from the local store only.
//
// One filter model (Task 3.7): the query bar's text. The Filter menu and the legend strip write clauses into it, the
// list is the query compiled over the local store on every keystroke, and the URL keeps it (`?q=`), so a reload, a
// shared link or a saved search (the sidebar's Views) opens the same list. "Include archived" adds server search's
// archived matches under the list. Display settings are saved per page in the local store (`DisplaySettings`).
import { parseQuery, type ParseError } from "@filigree/query";
import { workspaceObjectName } from "@filigree/sync";
import { useNavigate, useRouter, useSearch } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { activeProjects, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { Board } from "@/components/issues/board";
import { BulkBar } from "@/components/issues/bulk-bar";
import { DisplayMenu, LayoutSwitch } from "@/components/issues/display-menu";
import { FilterMenu } from "@/components/issues/filter-menu";
import { activeLabels } from "@/components/issues/pickers";
import { StatusIcon } from "@/components/issues/status-icon";
import { ColumnHeader, VirtualIssueList, type VirtualIssueListHandle } from "@/components/issues/virtual-issue-list";
import { ArchivedResults } from "@/components/issues/archived-results";
import { SaveViewButton } from "@/components/issues/save-view";
import { QueryBar, useQueryBar } from "@/components/search-bar";
import { useShortcutLayer } from "@/components/shortcuts";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import {
  clearFilterClauses,
  displayKey,
  liveQuery,
  withoutFreeText,
  EMPTY_QUERY,
  filterForms,
  hasClauseValue,
  queryAst,
  toggleClauseValue,
  type IssueDisplay,
  type IssueGroup,
} from "@/lib/display";
import { entryLook, newIssueTarget, type StateEntry } from "@/lib/issue-groups";
import { listView } from "@/lib/list-view";
import { registerSelection, Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";

export interface IssuesSearch {
  project?: string;
  /** The query (the one filter model), exactly as typed: it may not parse. */
  q?: string;
}

export function validateIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  const out: IssuesSearch = {};
  if (typeof search.project === "string" && search.project !== "") out.project = search.project;
  if (typeof search.q === "string" && search.q !== "") out.q = search.q;
  return out;
}

/** `/my-issues` takes the query only. */
export function validateMyIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  const { q } = validateIssuesSearch(search);
  return q === undefined ? {} : { q };
}

function SkeletonRows() {
  return (
    <div aria-hidden className="flex flex-col">
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className="flex h-row items-center gap-3 border-b px-4">
          <div className="hidden h-3 w-12 rounded-sm bg-muted sm:block" />
          <div className="size-4 rounded-full bg-muted" />
          <div className="h-3 rounded-sm bg-muted" style={{ width: `${30 + ((i * 17) % 40)}%` }} />
        </div>
      ))}
    </div>
  );
}

/**
 * The legend's key: each state's symbol, name and count in one hairline-ruled box. A click filters the
 * list to that state (adds its name to the query's `state:` clause) or, when it is already there, takes it out;
 * either way the list jumps to its group. A state in the filter is pressed. A state with no issues and
 * not in the filter is disabled. Below 640px an entry is its symbol and count only (the name stays its
 * accessible name, "Done, 6"). 44px tall on coarse pointers.
 */
const LegendKey = observer(function LegendKey({
  entries,
  query,
  onClick,
}: {
  entries: StateEntry[];
  query?: string;
  onClick?: (entry: StateEntry) => void;
}) {
  const { store } = useWorkspace();
  const ast = query === undefined ? null : queryAst(query);
  return (
    <ul className="flex h-[26px] min-w-0 overflow-x-auto rounded-md border bg-field [scrollbar-width:none] pointer-coarse:h-11">
      {entries.map((entry) => {
        const count = entry.issues.length;
        const on = hasClauseValue(ast, "state", filterForms.state(entry.name));
        return (
          <li key={entry.id} className="flex shrink-0 border-l first:border-l-0">
            <button
              type="button"
              aria-label={`${entry.name}, ${count}`}
              aria-pressed={onClick === undefined ? undefined : on}
              disabled={onClick === undefined || (count === 0 && !on)}
              onClick={() => onClick?.(entry)}
              className={cn(
                "flex items-center gap-1.5 px-2.5 text-sm whitespace-nowrap outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:text-ink-2 disabled:hover:bg-transparent sm:px-3",
                on && "bg-selected font-semibold hover:bg-selected",
              )}
            >
              <StatusIcon category={entry.category} {...entryLook(store, entry)} className="size-[15px]" />
              <span className="hidden sm:inline">{entry.name}</span>
              <span className="font-bold tabular-nums">{count}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
});

/** The strip of states under the page header. */
function LegendStrip({ entries, query, onClick }: { entries: StateEntry[]; query: string; onClick: (entry: StateEntry) => void }) {
  return (
    <nav aria-label="States" className="flex h-strip shrink-0 items-center gap-3 border-b px-4 pointer-coarse:h-auto pointer-coarse:py-1.5">
      <span aria-hidden className="caps hidden md:inline">
        Legend
      </span>
      <LegendKey entries={entries} query={query} onClick={onClick} />
    </nav>
  );
}

/**
 * The parser's error under the query bar: what is wrong, and where. Not a live region: it would be read out at every
 * half-typed clause (`state:` before its value). The bar points at it with `aria-describedby` while it is invalid (M5).
 */
function QueryError({ id, error, query }: { id: string; error: ParseError; query: string }) {
  const at = error.offset >= query.length ? "at the end" : `at character ${error.offset + 1}`;
  return (
    <p id={id} data-query-error className="flex min-h-8 shrink-0 items-center gap-1.5 border-b px-4 py-1 text-sm">
      <span className="text-destructive">{error.message}</span>
      <span className="text-ink-2">({at})</span>
    </p>
  );
}

/**
 * How long the URL may lag the query bar: typing changes the page's own state at once (the list follows in the same
 * frame), the URL once typing pauses, so a keystroke never waits on a router navigation.
 */
const URL_DELAY_MS = 300;

/** The search params with `q` set to `query` (left out when empty). */
function withQuery<S extends IssuesSearch>(prev: S, query: string): S {
  const rest = { ...prev };
  delete rest.q;
  return query === "" ? rest : { ...rest, q: query };
}

export function IssuesPage() {
  const search = useSearch({ from: "/w/$slug/issues" });
  const navigate = useNavigate({ from: "/w/$slug/issues" });
  return (
    <IssueListPage
      mine={false}
      projectKey={search.project}
      urlQuery={search.q ?? EMPTY_QUERY}
      onUrlQuery={(q) => void navigate({ search: (prev) => withQuery(prev, q), replace: true })}
    />
  );
}

export function MyIssuesPage() {
  const search = useSearch({ from: "/w/$slug/my-issues" });
  const navigate = useNavigate({ from: "/w/$slug/my-issues" });
  return (
    <IssueListPage
      mine
      projectKey={undefined}
      urlQuery={search.q ?? EMPTY_QUERY}
      onUrlQuery={(q) => void navigate({ search: (prev) => withQuery(prev, q), replace: true })}
    />
  );
}

/**
 * The page's query: the URL's, or what the user has typed since (ahead of the URL until `URL_DELAY_MS` passes).
 * Any navigation this page did not make (a link, a saved search, Back, a sidebar link to this same page) sets it
 * to the query the navigation lands on, before the destination renders; so does another `page` (one project's
 * list to the next), in the same render. The page never shows another page's query.
 */
function usePageQuery(page: string, urlQuery: string, onUrlQuery: (q: string) => void): [string, (q: string) => void] {
  const router = useRouter();
  const [state, setState] = useState({ page, text: urlQuery });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The query this page last sent to the URL, until its navigation starts. */
  const written = useRef<string | null>(null);
  let text = state.text;
  if (page !== state.page) {
    text = urlQuery;
    setState({ page, text });
  }
  useEffect(
    () =>
      router.subscribe("onBeforeNavigate", ({ toLocation }) => {
        const q = (toLocation.search as IssuesSearch).q ?? EMPTY_QUERY;
        if (written.current !== null && q === written.current) {
          written.current = null;
          return;
        }
        clearTimeout(timer.current);
        written.current = null;
        setState((prev) => (prev.text === q ? prev : { ...prev, text: q }));
      }),
    [router],
  );
  useEffect(() => () => clearTimeout(timer.current), []);
  const write = useRef(onUrlQuery);
  write.current = onUrlQuery;
  const set = (q: string) => {
    setState((prev) => ({ ...prev, text: q }));
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      written.current = q;
      write.current(q);
    }, URL_DELAY_MS);
  };
  return [text, set];
}

const IssueListPage = observer(function IssueListPage({
  mine,
  projectKey,
  urlQuery,
  onUrlQuery,
}: {
  mine: boolean;
  projectKey: string | undefined;
  /** The query in the URL (`?q=`). */
  urlQuery: string;
  /** Writes the query to the URL (a replace, not a new history entry). */
  onUrlQuery: (q: string) => void;
}) {
  const { workspace, user, store, display: displays } = useWorkspace();
  const createIssue = useCreateIssue();
  const bar = useQueryBar();
  const listHandle = useRef<VirtualIssueListHandle>(null);
  const [selection] = useState(() => new Selection());
  const pageId = mine ? "mine" : (projectKey ?? "");
  const [query, setQuery] = usePageQuery(pageId, urlQuery, onUrlQuery);
  /** Where the caret was after the bar's last edit, for the query it produced (`liveQuery`); anything else typed it: none. */
  const [caret, setCaret] = useState<{ query: string; at: number } | null>(null);
  const onBar = (q: string, at: number) => {
    setQuery(q);
    setCaret({ query: q, at });
  };
  const [searchOpen, setSearchOpen] = useState(false);
  // Per page: another project's list starts without it (M9).
  const [archivedFor, setArchivedFor] = useState<string | null>(null);
  const includeArchived = archivedFor === pageId;
  const setIncludeArchived = (on: boolean) => setArchivedFor(on ? pageId : null);
  const errorId = useId();
  /** A legend click's jump, done once the list shows the query it was made with. */
  const [jump, setJump] = useState<{ groupId: string; query: string } | null>(null);
  // In the commit, as the issue page registers its issue: a shortcut right after a page change never sees the
  // previous page's selection (or no target at all).
  useLayoutEffect(() => registerSelection(selection), [selection]);
  // `/` focuses the query bar (the keymap's list layer, shortcuts.ts); below 1024px it opens it first.
  const header = useRef<HTMLDivElement>(null);
  useShortcutLayer({
    search: () => {
      if (header.current?.contains(bar.view.dom) === true) {
        bar.focus();
        return true;
      }
      if (header.current?.querySelector('button[aria-label="Filter issues"]') == null) return false;
      setSearchOpen(true);
    },
  });

  const project = projectKey === undefined ? undefined : [...store.projects.values()].find((p) => p.key === projectKey);
  const unknownProject = projectKey !== undefined && project === undefined;
  const firstLoad = store.lastSyncIds[workspaceObjectName(workspace.id)] === undefined;

  const page = displayKey(workspace.slug, mine ? "my-issues" : "issues", project?.key);
  const display = displays.get(page);
  const setDisplay = (next: IssueDisplay) => displays.set(page, next);

  // While the query does not parse (mid-way through `state:`), the list keeps the last one that did, and the bar
  // shows the error: the list never jumps to every issue and back as you type.
  const parsed = parseQuery(query);
  const lastValid = useRef(parsed.ok ? query : EMPTY_QUERY);
  if (parsed.ok) lastValid.current = query;
  // The word being typed matches as a prefix in the list only (user ruling 2026-12-15). Applied to the text as typed:
  // a word that is a keyword alone (`or` on the way to `order`) reads as a word with its `*`, so a query the parser
  // refuses as typed may still filter while it is being typed.
  const typed = liveQuery(query, caret !== null && caret.query === query ? caret.at : null);
  const typedOk = typed === query ? parsed.ok : parseQuery(typed).ok;
  /** The query the list shows: the one typed (prefix applied), or the last that parsed. */
  const filtered = typedOk ? query : lastValid.current;
  const live = typedOk ? typed : lastValid.current;

  // The page's issues (one project's, every visible one's, or the user's own), the legend and the groups:
  // derived once per inputs and store change (list-view.ts), so a return to this page recomputes nothing.
  const { states, hasIssues: anyIssues, entries, shown, groups } = listView(store, { mine, userId: user.id, projectId: project?.id, display, query: live });
  const board = display.layout === "board";

  const onLegend = (entry: StateEntry) => {
    const next = toggleClauseValue(query, "state", filterForms.state(entry.name));
    setQuery(next);
    // The list jumps to the state's group only when it groups by state (another grouping has no such band).
    if (!board && display.groupBy === "state") setJump({ groupId: entry.id, query: next });
  };
  // The jump waits for the list to show the new query.
  useEffect(() => {
    if (jump === null || jump.query !== query) return;
    listHandle.current?.jumpTo(jump.groupId);
    setJump(null);
  }, [jump, query]);

  /** "+" on a state group: this project's state, or on All issues the first active project's (by key). */
  const newIn = (group: IssueGroup) => {
    const entry = entries.find((e) => e.id === group.groupId);
    const state =
      entry === undefined
        ? undefined
        : newIssueTarget(
            entry,
            project?.id,
            activeProjects(store).map((p) => p.id),
          );
    createIssue.open(state?.projectId ?? project?.id, state?.id);
  };

  const hasIssues = !unknownProject && anyIssues;
  const title = mine ? "My issues" : (project?.name ?? (unknownProject ? projectKey! : "All issues"));
  const listLabel = mine ? "My issues" : project ? `Issues in ${project.name}` : "All issues";
  const filterMenu = (
    <FilterMenu
      query={query}
      onChange={setQuery}
      states={entries}
      members={[...store.members.values()].sort((a, b) => a.name.localeCompare(b.name))}
      labels={activeLabels(store)}
      includeArchived={includeArchived}
      onIncludeArchived={setIncludeArchived}
    />
  );
  const queryBar = (className: string, autoFocus = false) => (
    <QueryBar value={query} onChange={onBar} invalid={!parsed.ok} describedBy={errorId} className={className} autoFocus={autoFocus} />
  );
  const toolbar = hasIssues ? (
    <>
      {queryBar("w-72")}
      <SaveViewButton query={query} />
      {filterMenu}
      <DisplayMenu display={display} onChange={setDisplay} />
      <LayoutSwitch display={display} onChange={setDisplay} />
    </>
  ) : null;
  const narrowToolbar = hasIssues ? (
    searchOpen ? (
      <>
        {queryBar("flex-1", true)}
        <SaveViewButton query={query} />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close the filter box"
          onClick={() => {
            // As the old filter box's close: the typed text goes, the Filter menu's and the legend's clauses stay.
            setQuery(withoutFreeText(query, lastValid.current));
            setSearchOpen(false);
          }}
        >
          <X aria-hidden />
        </Button>
      </>
    ) : (
      <>
        <Button variant="ghost" size="icon-sm" aria-label="Filter issues" onClick={() => setSearchOpen(true)}>
          <Search aria-hidden />
        </Button>
        {filterMenu}
        <DisplayMenu display={display} onChange={setDisplay} />
        <span className="ml-auto" />
        <LayoutSwitch display={display} onChange={setDisplay} />
      </>
    )
  ) : null;

  return (
    <>
      <div ref={header} className="contents">
      <PageHeader
        title={title}
        projectKey={project?.key}
        count={firstLoad || unknownProject ? undefined : shown.length}
        onNewIssue={() => createIssue.open(project?.id)}
        toolbar={toolbar}
        narrowToolbar={narrowToolbar}
      />
      </div>
      {hasIssues && !parsed.ok && query !== "" && <QueryError id={errorId} error={parsed.error} query={query} />}
      {hasIssues && <LegendStrip entries={entries} query={query} onClick={onLegend} />}
      {hasIssues && !board && <ColumnHeader properties={display.properties} />}
      {/* `data-query`: the query this list is filtered by (the search spec reads it to find the frame that drew it). */}
      <div className="relative flex min-h-0 flex-1 flex-col" data-query={filtered}>
        {unknownProject ? (
          firstLoad ? (
            <SkeletonRows />
          ) : (
            <p className="px-4 py-10 text-sm text-ink-2">There is no project {projectKey}, or you can't see it.</p>
          )
        ) : hasIssues ? (
          shown.length === 0 && !board ? (
            <div className="flex flex-col items-start gap-4 px-4 py-10 text-sm text-ink-2">
              <span>No issues match these filters</span>
              <Button variant="outline" size="sm" onClick={() => setQuery(clearFilterClauses(query) === query ? EMPTY_QUERY : clearFilterClauses(query))}>
                Clear filters
              </Button>
            </div>
          ) : board ? (
            <Board columns={groups} states={states} display={display} selection={selection} label={listLabel} onNewIssue={newIn} />
          ) : (
            <VirtualIssueList groups={groups} display={display} selection={selection} label={listLabel} onNewIssue={newIn} handle={listHandle} filterKey={live} />
          )
        ) : firstLoad ? (
          <SkeletonRows />
        ) : (
          // The empty state carries the legend: the states this list will group by, each at zero.
          <div className="flex flex-col items-start gap-4 px-4 py-10 text-sm text-ink-2">
            <span>{mine ? "No issues are assigned to you" : project ? `No issues in ${project.name} yet` : "No issues yet"}</span>
            {entries.length > 0 && <LegendKey entries={entries} />}
            <Button variant="outline" size="sm" onClick={() => createIssue.open(project?.id)}>
              New issue
            </Button>
          </div>
        )}
        <BulkBar selection={selection} />
      </div>
      {hasIssues && includeArchived && (
        <ArchivedResults query={query} scope={mine ? { assignee: "me" } : project === undefined ? null : { project: project.key }} liveIds={new Set(shown.map((i) => i.id))} />
      )}
    </>
  );
});
