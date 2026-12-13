// The checkbox (DESIGN.md, Components → Checkbox; Task 2.5): a 14px box with a 2px radius and the control
// boundary (ink-3, ≥3:1) on the field ground. Checked, it fills with ink and shows a sheet-coloured check:
// water stays rare (one water fill per screen, the primary action), and the selected row's water tint
// already says "selected". Its hit area grows to 24px, 44px on coarse pointers, without moving the box.
import { Check } from "lucide-react";
import { Checkbox as CheckboxPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn(
        "relative grid size-3.5 shrink-0 place-items-center rounded-sm border border-input bg-field text-sheet outline-none transition-colors",
        "before:absolute before:-inset-[5px] before:content-[''] pointer-coarse:before:-inset-[15px]",
        "hover:border-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-[state=checked]:border-ink data-[state=checked]:bg-ink disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <CheckboxPrimitive.Indicator className="grid place-items-center">
        <Check aria-hidden className="size-3" />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
