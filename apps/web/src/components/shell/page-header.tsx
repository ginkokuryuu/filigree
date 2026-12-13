// The page header of list pages (UI layout spec §2): title, project key chip, issue count, and the
// page's one primary action. The filter box and the Filter and Display menus arrive in Phase 2.
import { Plus } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";

export function PageHeader({
  title,
  projectKey,
  count,
  onNewIssue,
  children,
}: {
  title: string;
  projectKey?: string | undefined;
  /** Issues shown; omitted until the first load has finished. */
  count?: number | undefined;
  onNewIssue: () => void;
  children?: ReactNode;
}) {
  return (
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
          <span className="sr-only"> {count === 1 ? "issue" : "issues"}</span>
        </span>
      )}
      <div className="ml-auto flex items-center gap-2">
        {children}
        <Button size="sm" onClick={onNewIssue}>
          <Plus aria-hidden />
          New issue
        </Button>
      </div>
    </header>
  );
}
