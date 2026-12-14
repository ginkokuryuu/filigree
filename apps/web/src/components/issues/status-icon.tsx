import type { WorkflowStateCategory } from "@filigree/domain";
import type { StateLook } from "@/lib/state-look";
import { cn } from "@/lib/utils";

export type { StateLook };

// The legend's state symbols: line symbols in one 1.5px stroke on a 16px grid. Each category has its
// own shape as well as its colour, so colour is never the only signal (§9).
const COLOUR: Record<WorkflowStateCategory, string> = {
  backlog: "text-status-backlog",
  unstarted: "text-status-unstarted",
  started: "text-status-started",
  completed: "text-status-completed",
  canceled: "text-status-canceled",
};

/** A pie wedge of `fill` of a turn inside the circle, from 12 o'clock, clockwise. */
function wedge(fill: number): string {
  const f = Math.min(Math.max(fill, 0.05), 0.95);
  const r = 3.5;
  const a = f * 2 * Math.PI;
  const n = (v: number) => String(Math.round(v * 1000) / 1000);
  return `M8 8V${n(8 - r)}A${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${n(8 + r * Math.sin(a))} ${n(8 - r * Math.cos(a))}Z`;
}

function Shape({ category, fill }: { category: WorkflowStateCategory; fill: number }) {
  switch (category) {
    case "backlog":
      return <circle cx="8" cy="8" r="6.25" strokeDasharray="1.8 2.3" />;
    case "unstarted":
      return <circle cx="8" cy="8" r="6.25" />;
    case "started":
      return (
        <>
          <circle cx="8" cy="8" r="6.25" />
          <path d={wedge(fill)} fill="currentColor" stroke="none" />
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
export function StatusIcon({
  category,
  fill = 0.5,
  tone = "default",
  className,
}: {
  category: WorkflowStateCategory | undefined;
  /** A started state's wedge, as a fraction of a turn (see `StateLook`). */
  fill?: number;
  tone?: StateLook["tone"];
  className?: string;
}) {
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
      className={cn("size-4 shrink-0", tone === "feedback" && c === "started" ? "text-contour" : COLOUR[c], className)}
    >
      <Shape category={c} fill={fill} />
    </svg>
  );
}
