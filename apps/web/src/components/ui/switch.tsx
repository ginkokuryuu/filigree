// The switch (DESIGN.md, Components → Switch; Task 2.7): an on/off setting that applies at once. A 32 by 18px
// track with the 3px box radius (avatars are the only circles) and the control boundary (ink-3, ≥3:1) on the
// field ground, and a 12px square thumb in ink-2. On, the track fills with ink and the thumb turns
// sheet-coloured and slides right: as the checkbox, not water, which stays the one primary action. Its hit
// area grows to 44px on coarse pointers without moving the track.
import { Switch as SwitchPrimitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Switch({ className, ...props }: ComponentProps<typeof SwitchPrimitive.Root>) {
  return (
    <SwitchPrimitive.Root
      data-slot="switch"
      className={cn(
        "group/switch relative inline-flex h-[18px] w-8 shrink-0 items-center rounded-md border border-input bg-field p-0.5 outline-none transition-colors",
        "before:absolute before:-inset-x-1.5 before:-inset-y-[11px] before:content-[''] pointer-coarse:before:-inset-x-1.5 pointer-coarse:before:-inset-y-[13px]",
        "hover:border-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
        "data-[state=checked]:border-ink data-[state=checked]:bg-ink disabled:opacity-50",
        className,
      )}
      {...props}
    >
      <SwitchPrimitive.Thumb className="block size-3 rounded-sm bg-ink-2 transition-transform data-[state=checked]:translate-x-3.5 data-[state=checked]:bg-sheet" />
    </SwitchPrimitive.Root>
  );
}
