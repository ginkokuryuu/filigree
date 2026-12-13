import type { WorkflowStateCategory } from "@filigree/domain";
import { CircleCheck, CircleDashed, CircleDot, Circle, CircleX, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

// Each category has its own shape as well as its colour, so colour is never the only signal (§9).
const ICONS: Record<WorkflowStateCategory, { icon: LucideIcon; className: string }> = {
  backlog: { icon: CircleDashed, className: "text-status-backlog" },
  unstarted: { icon: Circle, className: "text-status-unstarted" },
  started: { icon: CircleDot, className: "text-status-started" },
  completed: { icon: CircleCheck, className: "text-status-completed" },
  canceled: { icon: CircleX, className: "text-status-canceled" },
};

/** A workflow state's icon. Decorative: the state's name is always shown or read beside it. */
export function StatusIcon({ category, className }: { category: WorkflowStateCategory | undefined; className?: string }) {
  const { icon: Icon, className: colour } = ICONS[category ?? "backlog"];
  return <Icon aria-hidden className={cn("size-4 shrink-0", colour, className)} strokeWidth={2} />;
}
