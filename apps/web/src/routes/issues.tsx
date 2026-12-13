// `/w/:slug/issues`: every issue the user can see, or one project's (`?project=KEY`), grouped by
// workflow state, newest first within a group. Under the page header, the legend strip: each state's
// symbol, name and count; a state jumps to its group. A plain list (virtualized in Task 2.5), rendered
// from the local store only.
import type { WorkflowState, WorkflowStateCategory } from "@filigree/domain";
import { useSearch } from "@tanstack/react-router";
import { ChevronDown, Plus } from "lucide-react";
import { observer } from "mobx-react-lite";
import { useId, useRef, useState } from "react";
import { useCreateIssue } from "@/components/issues/create-issue-dialog";
import { IssueRow, ROW_GRID } from "@/components/issues/issue-row";
import { StatusIcon } from "@/components/issues/status-icon";
import { PageHeader } from "@/components/shell/page-header";
import { Button } from "@/components/ui/button";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";

export interface IssuesSearch {
  project?: string;
}

export function validateIssuesSearch(search: Record<string, unknown>): IssuesSearch {
  return typeof search.project === "string" && search.project !== "" ? { project: search.project } : {};
}

/** The legend's order: the workflow, start to finish. */
const WORKFLOW: WorkflowStateCategory[] = ["backlog", "unstarted", "started", "completed", "canceled"];
/** The groups' order: work in hand first. */
const GROUP_ORDER: WorkflowStateCategory[] = ["started", "unstarted", "backlog", "completed", "canceled"];

/**
 * One state in the legend and one group in the list. Across projects ("All issues"), states with the
 * same name and category are one entry: `states` holds each project's state, in project order.
 */
interface StateEntry {
  id: string;
  name: string;
  category: WorkflowStateCategory;
  position: number;
  states: WorkflowState[];
  issues: IssueView[];
}

function legendOf(states: WorkflowState[], issues: IssueView[]): StateEntry[] {
  const entries = new Map<string, StateEntry>();
  const byState = new Map<string, StateEntry>();
  for (const s of [...states].sort((a, b) => a.position - b.position)) {
    const id = `${s.category}:${s.name}`;
    let entry = entries.get(id);
    if (entry === undefined) {
      entry = { id, name: s.name, category: s.category, position: s.position, states: [], issues: [] };
      entries.set(id, entry);
    }
    entry.states.push(s);
    byState.set(s.id, entry);
  }
  // An issue whose state is not in the store yet (first load) still shows, under its own group.
  const orphans: StateEntry = { id: "unknown", name: "Unknown state", category: "backlog", position: Infinity, states: [], issues: [] };
  for (const issue of issues) (byState.get(issue.stateId) ?? orphans).issues.push(issue);
  return orphans.issues.length > 0 ? [...entries.values(), orphans] : [...entries.values()];
}

const byOrder = (order: WorkflowStateCategory[]) => (a: StateEntry, b: StateEntry) =>
  order.indexOf(a.category) - order.indexOf(b.category) || a.position - b.position;

/** The DOM id of a group, for the legend's jump. */
const groupDomId = (listId: string, entry: StateEntry) => `${listId}-${entry.id.replace(/[^a-z0-9]+/gi, "-")}`;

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
 * The legend's key: each state's symbol, name and count in one hairline-ruled box. A state with issues
 * jumps to its group; one without is disabled. Below 640px an entry is its symbol and count only (the
 * name stays its accessible name, "Done, 6"), so all five fit a phone. 44px tall on coarse pointers.
 */
function LegendKey({ entries, onJump }: { entries: StateEntry[]; onJump?: (entry: StateEntry) => void }) {
  return (
    <ul className="flex h-[26px] min-w-0 overflow-x-auto rounded-md border bg-field [scrollbar-width:none] pointer-coarse:h-11">
      {entries.map((entry) => {
        const count = entry.issues.length;
        return (
          <li key={entry.id} className="flex shrink-0 border-l first:border-l-0">
            <button
              type="button"
              aria-label={`${entry.name}, ${count}`}
              disabled={count === 0 || onJump === undefined}
              onClick={() => onJump?.(entry)}
              className="flex items-center gap-1.5 px-2.5 text-sm whitespace-nowrap outline-none transition-colors hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring disabled:text-ink-2 disabled:hover:bg-transparent sm:px-3"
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

/** The legend strip under the page header. */
function LegendStrip({ entries, onJump }: { entries: StateEntry[]; onJump: (entry: StateEntry) => void }) {
  return (
    <nav aria-label="States" className="flex h-strip shrink-0 items-center gap-3 border-b px-4 pointer-coarse:h-auto pointer-coarse:py-1.5">
      <span aria-hidden className="caps hidden md:inline">
        Legend
      </span>
      <LegendKey entries={entries} onJump={onJump} />
    </nav>
  );
}

/** The group header's collapse button: in the key column from 640px, beside "+" below. */
function CollapseButton({
  name,
  collapsed,
  onToggle,
  className,
}: {
  name: string;
  collapsed: boolean;
  onToggle: () => void;
  className: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={!collapsed}
      aria-label={`${collapsed ? "Expand" : "Collapse"} ${name}`}
      onClick={onToggle}
      className={cn(
        "size-7 place-items-center rounded-md text-ink-2 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:size-11",
        className,
      )}
    >
      <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", collapsed && "-rotate-90")} />
    </button>
  );
}

function Group({
  entry,
  domId,
  collapsed,
  onToggle,
  onNewIssue,
}: {
  entry: StateEntry;
  domId: string;
  collapsed: boolean;
  onToggle: () => void;
  onNewIssue: () => void;
}) {
  const headingId = `${domId}-heading`;
  return (
    <section id={domId} aria-labelledby={headingId}>
      {/* On the rows' grid: the symbol over the status column, the name over the titles. */}
      <div className="sticky top-0 z-10 grid h-group grid-cols-[16px_minmax(0,1fr)_auto] items-center gap-x-3 border-b bg-group pr-2 pl-4 pointer-coarse:h-touch sm:grid-cols-[64px_16px_minmax(0,1fr)_auto]">
        <CollapseButton name={entry.name} collapsed={collapsed} onToggle={onToggle} className="-ml-1.5 hidden sm:grid" />
        <StatusIcon category={entry.category} className="size-[15px]" />
        <h2 id={headingId} className="flex min-w-0 items-center gap-2 text-sm font-bold">
          <span className="truncate">{entry.name}</span>
          <span className="font-normal text-ink-2 tabular-nums">{entry.issues.length}</span>
        </h2>
        <div className="flex items-center">
          <CollapseButton name={entry.name} collapsed={collapsed} onToggle={onToggle} className="grid sm:hidden" />
          <Button variant="ghost" size="icon-sm" aria-label={`New issue in ${entry.name}`} onClick={onNewIssue} className="text-ink-2">
            <Plus aria-hidden />
          </Button>
        </div>
      </div>
      {!collapsed && (
        <div role="list" aria-labelledby={headingId}>
          {entry.issues.map((issue) => (
            <div role="listitem" key={issue.id}>
              <IssueRow issue={issue} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

export const IssuesPage = observer(function IssuesPage() {
  const { project: projectKey } = useSearch({ from: "/w/$slug/issues" });
  const { store, client } = useWorkspace();
  const createIssue = useCreateIssue();
  const listId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());

  const project = projectKey === undefined ? undefined : [...store.projects.values()].find((p) => p.key === projectKey);
  const issues = [...store.issues.values()]
    .filter((i) => project === undefined || i.projectId === project.id)
    .sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  const states = [...store.workflowStates.values()].filter((s) => project === undefined || s.projectId === project.id);
  const entries = legendOf(states, issues);
  const groups = entries.filter((e) => e.issues.length > 0).sort(byOrder(GROUP_ORDER));
  const firstLoad = !client.loadProgress.done;
  const unknownProject = projectKey !== undefined && project === undefined;

  const jump = (entry: StateEntry) => {
    setCollapsed((c) => {
      if (!c.has(entry.id)) return c;
      const next = new Set(c);
      next.delete(entry.id);
      return next;
    });
    const group = document.getElementById(groupDomId(listId, entry));
    if (group !== null && scroller.current !== null) {
      // The scroller is the group's offset parent; instant, so the jump is a state change, not motion.
      scroller.current.scrollTop = group.offsetTop;
      group.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    }
  };
  const toggle = (entry: StateEntry) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (!next.delete(entry.id)) next.add(entry.id);
      return next;
    });
  /** "+" on a group: this project (or the group's first project, on All issues) and its state. */
  const newIn = (entry: StateEntry) => {
    const state = (project && entry.states.find((s) => s.projectId === project.id)) ?? entry.states[0];
    createIssue.open(state?.projectId, state?.id);
  };

  const hasRows = !unknownProject && issues.length > 0;

  return (
    <>
      <PageHeader
        title={project?.name ?? (unknownProject ? projectKey : "All issues")}
        projectKey={project?.key}
        count={firstLoad || unknownProject ? undefined : issues.length}
        onNewIssue={() => createIssue.open(project?.id)}
      />
      {hasRows && (
        <>
          <LegendStrip entries={[...entries].sort(byOrder(WORKFLOW))} onJump={jump} />
          <div aria-hidden className={cn(ROW_GRID, "caps hidden h-7 items-center border-b md:grid")}>
            <span>Ref</span>
            <span />
            <span>Title</span>
            <span className="text-right">Created</span>
            <span />
          </div>
        </>
      )}
      <div ref={scroller} className="relative min-h-0 flex-1 overflow-y-auto">
        {unknownProject ? (
          firstLoad ? (
            <SkeletonRows />
          ) : (
            <p className="px-4 py-10 text-sm text-ink-2">There is no project {projectKey}, or you can't see it.</p>
          )
        ) : hasRows ? (
          <div aria-label={project ? `Issues in ${project.name}` : "All issues"} role="region">
            {groups.map((entry) => (
              <Group
                key={entry.id}
                entry={entry}
                domId={groupDomId(listId, entry)}
                collapsed={collapsed.has(entry.id)}
                onToggle={() => toggle(entry)}
                onNewIssue={() => newIn(entry)}
              />
            ))}
          </div>
        ) : firstLoad ? (
          <SkeletonRows />
        ) : (
          // The empty state carries the legend: the states this list will group by, each at zero.
          <div className="flex flex-col items-start gap-4 px-4 py-10 text-sm text-ink-2">
            <span>{project ? `No issues in ${project.name} yet` : "No issues yet"}</span>
            {entries.length > 0 && <LegendKey entries={[...entries].sort(byOrder(WORKFLOW))} />}
            <Button variant="outline" size="sm" onClick={() => createIssue.open(project?.id)}>
              New issue
            </Button>
          </div>
        )}
      </div>
    </>
  );
});
