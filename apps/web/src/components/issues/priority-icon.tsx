import { cn } from "@/lib/utils";

/** Issue priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low (the field arrives in Phase 2). */
export type Priority = 0 | 1 | 2 | 3 | 4;

export const PRIORITY_NAMES: Record<Priority, string> = { 0: "No priority", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low" };

const COLOUR: Record<Priority, string> = {
  0: "text-priority-none",
  1: "text-priority-urgent",
  2: "text-priority-high",
  3: "text-priority-medium",
  4: "text-priority-low",
};

/** Bars: how many of the three are drawn at full strength; the rest are drawn faint. */
const BARS: Record<2 | 3 | 4, number> = { 2: 3, 3: 2, 4: 1 };
const BAR_PATHS = ["M3.5 13V10", "M8 13V7", "M12.5 13V3"];

function Shape({ priority }: { priority: Priority }) {
  if (priority === 0) return <path d="M3 8h2M7 8h2M11 8h2" />;
  if (priority === 1) {
    // Its own mark: a filled square with an exclamation mark cut out in the ground colour.
    return (
      <>
        <rect x="2" y="2" width="12" height="12" rx="2" fill="currentColor" stroke="none" />
        <path d="M8 4.8v4" style={{ stroke: "var(--background)" }} />
        <circle cx="8" cy="11.2" r="0.6" style={{ stroke: "var(--background)", fill: "var(--background)" }} />
      </>
    );
  }
  const strong = BARS[priority];
  return (
    <>
      {BAR_PATHS.map((d, i) => (
        <path key={d} d={d} opacity={i < strong ? 1 : 0.28} />
      ))}
    </>
  );
}

/**
 * A priority's symbol: distinct shapes (dashes, one/two/three bars, a filled square), so colour is
 * never the only signal (§9). Decorative: the priority's name is shown or read beside it.
 */
export function PriorityIcon({ priority, className }: { priority: Priority; className?: string }) {
  return (
    <svg
      aria-hidden
      data-symbol="priority"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={cn("size-4 shrink-0", COLOUR[priority], className)}
    >
      <Shape priority={priority} />
    </svg>
  );
}
