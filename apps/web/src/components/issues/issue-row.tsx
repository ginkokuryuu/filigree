// One 40px list row (UI layout spec §3): checkbox · priority · key · status · title (with up to two label
// chips from 1024px) · created · updated · assignee, as the Display menu's properties choose. The whole row
// is a link to the issue, named by its key and title (the link's box covers the row); the checkbox and the
// pickers sit above it and change the issue in place. A row reads its own issue from the store by id, so
// an edit re-renders that row only.
//
// Task 2.8 (one frame per page change): a row mounts only light parts. Its pickers are plain buttons until used
// (pickers.tsx), its checkbox and avatar are plain elements, its link is a plain anchor that navigates through
// the router (`IssueLink`), and the column grid comes from the list, not from each row's own style.
import { useRouter } from "@tanstack/react-router";
import { Tag } from "lucide-react";
import { observer } from "mobx-react-lite";
import type { AnchorHTMLAttributes, CSSProperties, FocusEvent, MouseEvent } from "react";
import { MemberAvatar } from "@/components/member-avatar";
import { Checkbox } from "@/components/ui/checkbox";
import { PRIORITY_LABELS, type DisplayProperty } from "@/lib/display";
import type { Selection } from "@/lib/selection";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn, formatFullDate, formatShortDate } from "@/lib/utils";
import type { IssueView } from "@/store/workspace-store";
import { AssigneePicker, IssueLabels, LabelPicker, PriorityPicker, StatusPicker, useCanEdit } from "./pickers";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

/** `WEB-12`, or `WEB-?` until the server assigns the number (Review Focus 5). */
export function issueKeyLabel(issue: IssueView, projectKey: string | undefined): string {
  return issue.key ?? `${projectKey ?? "?"}-?`;
}

/** The route param of an issue: its key, or its id while the key is provisional. */
export const issueParam = (issue: IssueView) => issue.key ?? issue.id;

/**
 * A link to an issue's page: a plain anchor whose plain left click navigates in the app (a modified or middle
 * click, or one already handled, keeps the browser's own behaviour, as a router `Link` does). Rows and cards
 * use it: the router's `Link` builds and matches its location on every render, which a few dozen rows a page
 * could not afford.
 */
export function IssueLink({
  slug,
  issue,
  onClick,
  ...props
}: { slug: string; issue: IssueView } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, "href">) {
  const router = useRouter();
  const key = issueParam(issue);
  return (
    <a
      {...props}
      href={`/w/${encodeURIComponent(slug)}/issue/${encodeURIComponent(key)}`}
      onClick={(e) => {
        onClick?.(e);
        if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        // The page this link is on gives way to the issue's, and the focus goes to the body, as the link's removal
        // would send it. Let go of here, before the new page renders, it costs a small style update of the old page;
        // removed while focused, the link forced a style update inside the new page's commit (perf-headroom).
        if (document.activeElement === e.currentTarget) e.currentTarget.blur();
        void router.navigate({ to: "/w/$slug/issue/$key", params: { slug, key } });
      }}
    />
  );
}

/**
 * The list's column grid, shared by the rows, the column header and the group bands. Its columns follow
 * the shown properties, per breakpoint: the key from 640px, the dates from 768px (`rowGrid`). Its status and
 * title lines are named, so a group band puts its symbol over the status column and its name over the titles.
 * The list sets `rowGrid`'s variables once, on itself; its rows and bands inherit them.
 */
export const ROW_GRID = "grid grid-cols-(--cols) gap-x-3 px-4 sm:grid-cols-(--cols-sm) md:grid-cols-(--cols-md)";

/** The `--cols` variables of `ROW_GRID` for these properties. */
export function rowGrid(properties: readonly DisplayProperty[]): CSSProperties {
  const has = (p: DisplayProperty) => properties.includes(p);
  const columns = (from: "base" | "sm" | "md") => {
    const wide = from !== "base";
    const dated = from === "md";
    return [
      "14px", // checkbox
      has("priority") && "16px",
      wide && has("key") && "var(--spacing-key)",
      "[status-start] 16px [status-end title-start]", // status
      "minmax(0,1fr) [title-end]",
      dated && has("created") && "56px",
      dated && has("updated") && "56px",
      has("assignee") && "24px",
    ]
      .filter(Boolean)
      .join(" ");
  };
  return { "--cols": columns("base"), "--cols-sm": columns("sm"), "--cols-md": columns("md") } as CSSProperties;
}

function DateCell({ ms, label }: { ms: number; label: string }) {
  return (
    <time
      dateTime={new Date(ms).toISOString()}
      title={`${label} ${formatFullDate(ms)}`}
      className="hidden text-right text-xs text-ink-2 tabular-nums md:block"
    >
      {formatShortDate(ms)}
    </time>
  );
}

export const IssueRow = observer(function IssueRow({
  issueId,
  properties,
  selection,
}: {
  issueId: string;
  properties: readonly DisplayProperty[];
  selection: Selection;
}) {
  const { workspace, store } = useWorkspace();
  const canEdit = useCanEdit();
  const issue = store.issues.get(issueId);
  if (issue === undefined) return <div className="h-row border-b pointer-coarse:h-touch" />;
  const project = store.projects.get(issue.projectId);
  const state = store.workflowStates.get(issue.stateId);
  const assignee = issue.assigneeId === null ? undefined : store.members.get(issue.assigneeId);
  const key = issueKeyLabel(issue, project?.key);
  const has = (p: DisplayProperty) => properties.includes(p);
  const selected = selection.isSelected(issue.id);
  const focused = selection.isFocused(issue.id);
  const selecting = selection.size > 0;
  const hasLabels = (store.labelIds.get(issue.id)?.size ?? 0) > 0;

  // Keyboard focus on the row (Tab onto its link or a picker) is where J and K continue from (shortcuts.ts).
  const onFocus = (e: FocusEvent) => {
    if (e.target instanceof Element && e.target.matches(":focus-visible")) selection.focus(issue.id);
  };

  const onCheck = (e: MouseEvent) => {
    e.preventDefault();
    if (e.shiftKey) selection.selectRange(issue.id);
    else selection.toggle(issue.id);
  };

  return (
    <div
      onFocus={onFocus}
      data-issue-id={issue.id}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      className={cn(
        ROW_GRID,
        // Contained: a row's own changes (hover, focus, a picker waking) never restyle or lay out the rest.
        "group/row relative h-row [contain:content] items-center border-b text-sm pointer-coarse:h-touch not-data-selected:not-data-focused:hover:bg-hover",
        "has-[a:focus-visible]:bg-selected data-selected:bg-selected data-focused:bg-selected",
        // Keyboard focus on the row's link: the 2px water ring inside the row (DESIGN.md), distinct from the selection tint.
        "has-[a:focus-visible]:outline-2 has-[a:focus-visible]:-outline-offset-2 has-[a:focus-visible]:outline-ring",
        "data-focused:outline-2 data-focused:-outline-offset-2 data-focused:outline-ring",
      )}
    >
      <Checkbox
        aria-label={`Select ${key}`}
        checked={selected}
        onClick={onCheck}
        className={cn(
          "z-10 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100 data-[state=checked]:opacity-100 pointer-coarse:opacity-100",
          selecting && "opacity-100",
        )}
      />
      {has("priority") && (
        <PriorityPicker issues={[issue]} label={`Priority: ${PRIORITY_LABELS[issue.priority]}`} disabled={!canEdit} className="size-4 justify-center">
          <PriorityIcon priority={issue.priority} />
        </PriorityPicker>
      )}
      {has("key") && (
        <span className={cn("hidden truncate key-ref text-xs text-ink-2 sm:block", issue.key === null && "unconfirmed")}>{key}</span>
      )}
      <StatusPicker issues={[issue]} label={`Status: ${state?.name ?? "unknown"}`} disabled={!canEdit} className="size-4 justify-center">
        <StatusIcon category={state?.category} {...store.stateLook(issue.stateId)} />
      </StatusPicker>
      <div className="flex min-w-0 items-center gap-2">
        <IssueLink
          slug={workspace.slug}
          issue={issue}
          aria-label={`${key} ${issue.title}`}
          className="min-w-0 truncate outline-none after:absolute after:inset-0 after:content-['']"
        >
          {issue.title}
        </IssueLink>
        {has("labels") && (
          <LabelPicker
            issues={[issue]}
            label={hasLabels ? "Labels" : "Add labels"}
            disabled={!canEdit}
            align="end"
            className={cn("ml-auto hidden shrink-0 lg:inline-flex", !hasLabels && "size-5 justify-center text-ink-2 opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100")}
          >
            {hasLabels ? <IssueLabels issueId={issue.id} /> : <Tag aria-hidden className="size-3.5" />}
          </LabelPicker>
        )}
      </div>
      {has("created") && <DateCell ms={issue.createdAt} label="Created" />}
      {has("updated") && <DateCell ms={issue.updatedAt} label="Updated" />}
      {has("assignee") && (
        <AssigneePicker issues={[issue]} label={`Assignee: ${assignee?.name ?? "unassigned"}`} disabled={!canEdit} className="size-6 rounded-full">
          <MemberAvatar name={assignee?.name ?? null} image={assignee?.image ?? null} />
        </AssigneePicker>
      )}
    </div>
  );
});
