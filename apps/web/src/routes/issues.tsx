// `/w/:slug/issues` (every issue the user can see, or one project's with `?project=KEY`) and
// `/w/:slug/my-issues` (the issues assigned to the user, across the visible projects): the list or the
// board (UI layout spec §2–§4), with the page header's filter box, Filter and Display menus and layout
// switch, the legend strip, and the bulk bar. Rendered from the local store only.
//
// One filter model: the Filter menu and the legend strip write the same clauses, kept in the URL
// (`?filter=`), so a reload or a shared link keeps them; the filter box matches titles and keys as you
// type. Display settings are saved per page in the local store (`DisplaySettings`).
import { workspaceObjectName } from "@filigree/sync";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Search, X } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useEffect, useRef, useState } from "react";
import { activeProjects, useCreateIssue } from "@/components/issues/create-issue-dialog";
import { Board } from "@/components/issues/board";
import { BulkBar } from "@/components/issues/bulk-bar";
import { DisplayMenu, LayoutSwitch } from "@/components/issues/display-menu";
import { FilterMenu } from "@/components/issues/filter-menu";
import { activeLabels } from "@/components/issues/pickers";
import { StatusIcon } from "@/components/issues/status-icon";
import { ColumnHeader, VirtualIssueList, type VirtualIssueListHandle } from "@/components/issues/virtual-issue-list";
import { useShortcutLayer } from "@/components/shortcuts";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import {
  displayKey,
  EMPTY_FILTER,
  filterIssues,
  groupIssues,
  hasFilterValue,
  parseFilter,
  toggleFilterValue,
  type DisplayContext,
  type FilterClause,
  type IssueDisplay,
  type IssueFilter,
  type IssueGroup,
} from "@/lib/display";
import { byOrder, legendOf, newIssueTarget, WORKFLOW, type StateEntry } from "@/lib/issue-groups";
import { registerSelection, Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";

export interface IssuesSearch {
  project?: string;
  /** The filter's clauses (the Filter menu and the legend strip). */
  filter?: FilterClause[];
}

export function validateIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  const out: IssuesSearch = {};
  if (typeof search.project === "string" && search.project !== "") out.project = search.project;
  const filter = parseFilter(search.filter);
  if (filter.length > 0) out.filter = filter;
  return out;
}

/** `/my-issues` takes the filter only. */
export function validateMyIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  const { filter } = validateIssuesSearch(search);
  return filter === undefined ? {} : { filter };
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
 * list to that state (adds it to the state clause) or, when it is already in the clause, takes it out;
 * either way the list jumps to its group. A state in the filter is pressed. A state with no issues and
 * not in the filter is disabled. Below 640px an entry is its symbol and count only (the name stays its
 * accessible name, "Done, 6"). 44px tall on coarse pointers.
 */
function LegendKey({
  entries,
  filter,
  onClick,
}: {
  entries: StateEntry[];
  filter?: IssueFilter;
  onClick?: (entry: StateEntry) => void;
}) {
  return (
    <ul className="flex h-[26px] min-w-0 overflow-x-auto rounded-md border bg-field [scrollbar-width:none] pointer-coarse:h-11">
      {entries.map((entry) => {
        const count = entry.issues.length;
        const on = filter !== undefined && hasFilterValue(filter, "state", entry.id);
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
              <StatusIcon category={entry.category} className="size-[15px]" />
              <span className="hidden sm:inline">{entry.name}</span>
              <span className="font-bold tabular-nums">{count}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** The strip of states under the page header. */
function LegendStrip({ entries, filter, onClick }: { entries: StateEntry[]; filter: IssueFilter; onClick: (entry: StateEntry) => void }) {
  return (
    <nav aria-label="States" className="flex h-strip shrink-0 items-center gap-3 border-b px-4 pointer-coarse:h-auto pointer-coarse:py-1.5">
      <span aria-hidden className="caps hidden md:inline">
        Legend
      </span>
      <LegendKey entries={entries} filter={filter} onClick={onClick} />
    </nav>
  );
}

/** The filter box: titles and keys, as you type. Escape clears it. */
function FilterBox({ value, onChange, className, autoFocus }: { value: string; onChange: (v: string) => void; className?: string; autoFocus?: boolean }) {
  return (
    <div className={cn("relative flex items-center", className)}>
      <Search aria-hidden className="pointer-events-none absolute left-2 size-3.5 text-ink-2" />
      <input
        type="search"
        aria-label="Filter issues"
        placeholder="Filter issues…"
        value={value}
        autoFocus={autoFocus}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape" && value !== "") {
            e.preventDefault();
            onChange("");
          }
        }}
        className="h-8 w-full min-w-0 rounded-md border border-input bg-field pr-2 pl-7 text-base outline-none placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:h-11 md:text-sm [&::-webkit-search-cancel-button]:hidden"
      />
    </div>
  );
}

/** The search params without the filter, plus `clauses` when there are any. */
function withClauses<S extends IssuesSearch>(prev: S, clauses: FilterClause[]): S {
  const rest = { ...prev };
  delete rest.filter;
  return clauses.length === 0 ? rest : { ...rest, filter: clauses };
}

export function IssuesPage() {
  const search = useSearch({ from: "/w/$slug/issues" });
  const navigate = useNavigate({ from: "/w/$slug/issues" });
  return (
    <IssueListPage
      mine={false}
      projectKey={search.project}
      clauses={search.filter ?? []}
      onClauses={(clauses) => void navigate({ search: (prev) => withClauses(prev, clauses), replace: true })}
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
      clauses={search.filter ?? []}
      onClauses={(clauses) => void navigate({ search: (prev) => withClauses(prev, clauses), replace: true })}
    />
  );
}

const IssueListPage = observer(function IssueListPage({
  mine,
  projectKey,
  clauses,
  onClauses,
}: {
  mine: boolean;
  projectKey: string | undefined;
  /** The filter's clauses, from the URL. */
  clauses: FilterClause[];
  /** Writes new clauses to the URL (a replace, not a new history entry). */
  onClauses: (clauses: FilterClause[]) => void;
}) {
  const { workspace, user, store, display: displays } = useWorkspace();
  const createIssue = useCreateIssue();
  const listHandle = useRef<VirtualIssueListHandle>(null);
  const [selection] = useState(() => new Selection());
  const [text, setText] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  /** A legend click's jump, done once the list shows the filter it was made with. */
  const [jump, setJump] = useState<{ groupId: string; clauses: string } | null>(null);
  useEffect(() => registerSelection(selection), [selection]);
  // `/` focuses the filter box (the keymap's list layer, shortcuts.ts); below 1024px it opens it first.
  const header = useRef<HTMLDivElement>(null);
  useShortcutLayer({
    search: () => {
      const box = header.current?.querySelector<HTMLInputElement>('input[type="search"]');
      if (box) {
        box.focus();
        box.select();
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

  const filter: IssueFilter = clauses.length === 0 && text === "" ? EMPTY_FILTER : { text, clauses };
  const clausesKey = JSON.stringify(clauses);
  const setClauses = onClauses;
  const setFilter = (next: IssueFilter) => {
    if (next.text !== text) setText(next.text);
    if (JSON.stringify(next.clauses) !== clausesKey) setClauses(next.clauses);
  };

  // The page's issues before any filter: one project's, every visible one's, or the user's own.
  const base = [...store.issues.values()].filter((i) =>
    mine ? i.assigneeId === user.id : project === undefined || i.projectId === project.id,
  );
  const states = [...store.workflowStates.values()].filter((s) => project === undefined || s.projectId === project.id);
  const ctx: DisplayContext = { states, members: store.members, labels: store.labels, labelIds: store.labelIds, filter };
  // The legend counts every state under the other clauses, so a state filtered out still shows its count.
  const withoutStates: IssueFilter = { text: filter.text, clauses: filter.clauses.filter((c) => c.field !== "state") };
  const entries = legendOf(states, filterIssues(base, withoutStates, ctx)).sort(byOrder(WORKFLOW));
  const shown = filterIssues(base, filter, ctx);
  const groups = groupIssues(shown, display, ctx);
  const board = display.layout === "board";

  const onLegend = (entry: StateEntry) => {
    const next = toggleFilterValue(filter, "state", entry.id);
    setClauses(next.clauses);
    // The list jumps to the state's group only when it groups by state (another grouping has no such band).
    if (!board && display.groupBy === "state") setJump({ groupId: entry.id, clauses: JSON.stringify(next.clauses) });
  };
  // The jump waits for the list to show the new filter (the URL update re-renders the page).
  useEffect(() => {
    if (jump === null || jump.clauses !== clausesKey) return;
    listHandle.current?.jumpTo(jump.groupId);
    setJump(null);
  }, [jump, clausesKey]);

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

  const hasIssues = !unknownProject && base.length > 0;
  const title = mine ? "My issues" : (project?.name ?? (unknownProject ? projectKey! : "All issues"));
  const listLabel = mine ? "My issues" : project ? `Issues in ${project.name}` : "All issues";
  const filterMenu = (
    <FilterMenu
      filter={filter}
      onChange={setFilter}
      states={entries}
      members={[...store.members.values()].sort((a, b) => a.name.localeCompare(b.name))}
      labels={activeLabels(store)}
    />
  );
  const toolbar = hasIssues ? (
    <>
      <FilterBox value={text} onChange={setText} className="w-52" />
      {filterMenu}
      <DisplayMenu display={display} onChange={setDisplay} />
      <LayoutSwitch display={display} onChange={setDisplay} />
    </>
  ) : null;
  const narrowToolbar = hasIssues ? (
    searchOpen ? (
      <>
        <FilterBox value={text} onChange={setText} className="flex-1" autoFocus />
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close the filter box"
          onClick={() => {
            setText("");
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
      {hasIssues && <LegendStrip entries={entries} filter={filter} onClick={onLegend} />}
      {hasIssues && !board && <ColumnHeader properties={display.properties} />}
      <div className="relative flex min-h-0 flex-1 flex-col">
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
              <Button variant="outline" size="sm" onClick={() => setFilter(EMPTY_FILTER)}>
                Clear filters
              </Button>
            </div>
          ) : board ? (
            <Board columns={groups} states={states} display={display} selection={selection} label={listLabel} onNewIssue={newIn} />
          ) : (
            <VirtualIssueList groups={groups} display={display} selection={selection} label={listLabel} onNewIssue={newIn} handle={listHandle} />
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
    </>
  );
});
