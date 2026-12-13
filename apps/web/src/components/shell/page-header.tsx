// The page header of list pages (UI layout spec §2): title, project key chip, count, the page's tools
// (the filter box, the Filter and Display menus, the layout switch) and its one primary action. Below
// 1024px the tools move to a second row under the title (§2: below 768px, title row plus one icon row;
// between 768px and 1024px the sidebar leaves too little width for them beside the title).
import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/lib/use-media-query";

/** From 1024px the tools fit beside the title; below, they take a row of their own. */
const TOOLS_INLINE = "(min-width: 1024px)";

export function PageHeader({
  title,
  projectKey,
  count,
  countNoun = ["issue", "issues"],
  showCountNoun = false,
  onNewIssue,
  toolbar,
  narrowToolbar,
  children,
}: {
  title: string;
  projectKey?: string | undefined;
  /** What the page counts (issues shown, unread notifications); omitted until the first load has finished. */
  count?: number | undefined;
  /** What the count counts, singular and plural: read by assistive tech, or shown with `showCountNoun`. */
  countNoun?: readonly [string, string];
  /** Shows the noun after the count (`5 unread`), where a bare number could be misread as the rows shown. */
  showCountNoun?: boolean;
  /** The New issue button; a page without one leaves it out. */
  onNewIssue?: () => void;
  /** The page's tools beside the title, from 1024px. */
  toolbar?: ReactNode;
  /** The same tools as one icon row under the title, below 1024px. */
  narrowToolbar?: ReactNode;
  children?: ReactNode;
}) {
  const wide = useMediaQuery(TOOLS_INLINE);
  return (
    <>
    <header className="flex h-header shrink-0 items-center gap-2.5 border-b px-4">
      <h1 className="truncate text-lg font-bold">{title}</h1>
      {projectKey !== undefined && (
        <span className="rounded-md border px-1.5 py-px text-[11px] leading-4 font-bold tracking-[0.08em] text-ink-2">
          {projectKey}
        </span>
      )}
      {count !== undefined && (
        <span className="text-[0.9375rem] text-ink-2 tabular-nums">
          {count}
          <span className={showCountNoun ? undefined : "sr-only"}> {count === 1 ? countNoun[0] : countNoun[1]}</span>
        </span>
      )}
      <div className="ml-auto flex items-center gap-2">
        {wide && toolbar}
        {children}
        {onNewIssue !== undefined && (
          <Button size="sm" onClick={onNewIssue}>
            <Plus aria-hidden />
            New issue
          </Button>
        )}
      </div>
    </header>
    {!wide && narrowToolbar != null && (
      <div role="toolbar" aria-label="Issue tools" className="flex h-11 shrink-0 items-center gap-1.5 border-b px-3">
        {narrowToolbar}
      </div>
    )}
    </>
  );
}
