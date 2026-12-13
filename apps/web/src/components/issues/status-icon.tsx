import type { WorkflowStateCategory } from "@filigree/domain";
import { cn } from "@/lib/utils";

// The legend's state symbols: line symbols in one 1.5px stroke on a 16px grid. Each category has its
// own shape as well as its colour, so colour is never the only signal (§9).
const COLOUR: Record<WorkflowStateCategory, string> = {
  backlog: "text-status-backlog",
  unstarted: "text-status-unstarted",
  started: "text-status-started",
  completed: "text-status-completed",
  canceled: "text-status-canceled",
};

function Shape({ category }: { category: WorkflowStateCategory }) {
  switch (category) {
    case "backlog":
      return <circle cx="8" cy="8" r="6.25" strokeDasharray="1.8 2.3" />;
    case "unstarted":
      return <circle cx="8" cy="8" r="6.25" />;
    case "started":
      return (
        <>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M8 4.5A3.5 3.5 0 0 1 8 11.5Z" fill="currentColor" stroke="none" />
        </>
      );
    case "completed":
      return (
        <>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M5.4 8.2l1.8 1.8 3.4-3.6" />
        </>
      );
    case "canceled":
      return (
        <>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M5.9 5.9l4.2 4.2M10.1 5.9l-4.2 4.2" />
        </>
      );
  }
}

/** A workflow state's symbol. Decorative: the state's name is always shown or read beside it. */
export function StatusIcon({ category, className }: { category: WorkflowStateCategory | undefined; className?: string }) {
  const c = category ?? "backlog";
  return (
    <svg
      aria-hidden
      data-symbol="status"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("size-4 shrink-0", COLOUR[c], className)}
    >
      <Shape category={c} />
    </svg>
  );
}
