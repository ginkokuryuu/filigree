// The shortcut list (UI layout spec §6), opened with `?`, the palette's "Keyboard shortcuts" or the sidebar
// footer's keyboard button: every binding of `KEYMAP`, by area, so the list can never drift from the keys.
// A dialog with a sentence-case heading in the Title style (DESIGN.md, Overlays); each key a small key cap.
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { bindingKeys, KEYMAP, SHORTCUT_AREAS } from "./shortcuts";

/** One key as a cap: 20px, hairline box on the field ground, the Key style (600, tabular numerals). */
export function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-md border bg-field px-1 font-sans text-xs font-semibold text-ink-2 tabular-nums">
      {children}
    </kbd>
  );
}

export function ShortcutHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:max-w-2xl sm:p-6">
        <DialogHeader className="gap-1 pr-8">
          <DialogTitle className="text-lg leading-6 font-bold">Keyboard shortcuts</DialogTitle>
          <DialogDescription className="text-ink-2">Single keys work while you're not typing in a field.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2">
          {SHORTCUT_AREAS.map((area) => (
            <section key={area} aria-label={area} className="flex flex-col">
              <h3 className="caps pb-1">{area}</h3>
              <dl className="flex flex-col">
                {KEYMAP.filter((b) => b.area === area).map((b) => (
                  <div key={b.action} className="flex h-8 items-center justify-between gap-4 border-b last:border-b-0 pointer-coarse:h-11">
                    <dt className="min-w-0 truncate text-sm">{b.label}</dt>
                    <dd className="flex shrink-0 items-center gap-1">
                      {bindingKeys(b).map((k) => (
                        <KeyCap key={k}>{k}</KeyCap>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
