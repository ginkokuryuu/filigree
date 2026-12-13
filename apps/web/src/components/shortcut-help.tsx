// The shortcut list (UI layout spec §6), opened with `?`, the palette's "Keyboard shortcuts" or the sidebar
// footer's keyboard button: every binding of `KEYMAP`, by area, so the list can never drift from the keys.
// A dialog with a sentence-case heading in the Title style (DESIGN.md, Overlays); each key a small key cap.
// Its description says how to turn single-key shortcuts off (or back on) in Settings → Profile (WCAG 2.1.4).
import { Link } from "@tanstack/react-router";
import { observer } from "mobx-react-lite";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { bindingKeys, isApple, isSingleKey, KEYMAP, SHORTCUT_AREAS, singleKeyShortcutsOn } from "./shortcuts";

/** One key as a cap: 20px, hairline box on the field ground, the Key style (600, tabular numerals). */
export function KeyCap({ children }: { children: string }) {
  return (
    <kbd className="inline-flex h-5 min-w-5 items-center justify-center rounded-md border bg-field px-1 font-sans text-xs font-semibold text-ink-2 tabular-nums">
      {children}
    </kbd>
  );
}

export const ShortcutHelp = observer(function ShortcutHelp({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { workspace } = useWorkspace();
  const on = singleKeyShortcutsOn();
  const settings = (
    <Link
      to="/w/$slug/settings/profile"
      params={{ slug: workspace.slug }}
      onClick={() => onOpenChange(false)}
      className="text-water-text underline decoration-1 underline-offset-2 outline-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      Settings → Profile
    </Link>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] gap-5 overflow-y-auto p-5 sm:max-w-2xl sm:p-6">
        <DialogHeader className="gap-1 pr-8">
          <DialogTitle className="text-lg leading-6 font-bold">Keyboard shortcuts</DialogTitle>
          <DialogDescription className="text-ink-2">
            {on ? (
              <>Single-key shortcuts work while you're not typing in a field. You can turn them off in {settings}.</>
            ) : (
              <>Single-key shortcuts are off: only the keys with {isApple() ? "⌘, ⌥" : "Ctrl, Alt"}, Enter or Esc work. You can turn them back on in {settings}.</>
            )}
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-x-10 gap-y-5 sm:grid-cols-2">
          {SHORTCUT_AREAS.map((area) => (
            <section key={area} aria-label={area} className="flex flex-col">
              <h3 className="caps pb-1">{area}</h3>
              <dl className="flex flex-col">
                {KEYMAP.filter((b) => b.area === area).map((b) => (
                  <div key={b.action} className="flex h-8 items-center justify-between gap-4 border-b last:border-b-0 pointer-coarse:h-11">
                    <dt className={cn("min-w-0 truncate text-sm", !on && isSingleKey(b) && "text-ink-2")}>
                      {b.label}
                      {!on && isSingleKey(b) && <span className="sr-only">, off</span>}
                    </dt>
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
});
