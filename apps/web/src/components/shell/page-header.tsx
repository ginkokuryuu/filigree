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
    <header className="flex h-14 shrink-0 items-center gap-3 border-b px-4 md:px-6">
      <h1 className="truncate text-sm font-semibold">{title}</h1>
      {projectKey !== undefined && (
        <span className="rounded-sm border px-1.5 py-0.5 font-mono text-xs text-muted-foreground">{projectKey}</span>
      )}
      {count !== undefined && (
        <span className="text-sm text-muted-foreground tabular-nums">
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
