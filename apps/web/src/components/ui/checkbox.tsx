// The checkbox (DESIGN.md, Components → Checkbox; Task 2.5): a 14px box with a 2px radius and the control
// boundary (ink-3, ≥3:1) on the field ground. Checked, it fills with ink and shows a sheet-coloured check:
// water stays rare (one water fill per screen, the primary action), and the selected row's water tint
// already says "selected". Its hit area grows to 24px, 44px on coarse pointers, without moving the box.
//
// A plain `button role="checkbox"` rather than Radix's (Task 2.8): every list row has one, and the row must
// mount in a fraction of a frame. It keeps Radix's contract: `aria-checked`, `data-state`, Space toggles
// (a click), Enter does not (WAI-ARIA checkbox).
import { Check } from "lucide-react";
import type { ComponentProps, KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

export function Checkbox({
  className,
  checked,
  onKeyDown,
  ...props
}: Omit<ComponentProps<"button">, "role" | "type"> & { checked: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      data-state={checked ? "checked" : "unchecked"}
      data-slot="checkbox"
      className={cn(
        "relative grid size-3.5 shrink-0 place-items-center rounded-sm border border-input bg-field text-sheet outline-none transition-colors",
        "before:absolute before:-inset-[5px] before:content-[''] pointer-coarse:before:-inset-[15px]",
        "hover:border-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-[state=checked]:border-ink data-[state=checked]:bg-ink disabled:opacity-50",
        className,
      )}
      onKeyDown={(e: KeyboardEvent<HTMLButtonElement>) => {
        onKeyDown?.(e);
        if (e.key === "Enter") e.preventDefault();
      }}
      {...props}
    >
      {checked && (
        <span data-state="checked" className="grid place-items-center">
          <Check aria-hidden className="size-3" />
        </span>
      )}
    </button>
  );
}
