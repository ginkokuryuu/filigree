// The Display menu and the layout switch (UI layout spec §2): layout, group by, order by and the
// properties rows and cards show, saved per page in the local store. The button carries a dot when the
// page differs from the default.
import { Columns3, List, SlidersHorizontal } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  DEFAULT_DISPLAY,
  GROUP_BYS,
  isDefaultDisplay,
  effectiveOrder,
  ordersFor,
  PROPERTIES,
  type DisplayProperty,
  type IssueDisplay,
} from "@/lib/display";
import { cn } from "@/lib/utils";

const GROUP_NAMES: Record<IssueDisplay["groupBy"], string> = {
  state: "Status",
  assignee: "Assignee",
  priority: "Priority",
  label: "Label",
  none: "No grouping",
};
const ORDER_NAMES: Record<IssueDisplay["orderBy"], string> = {
  priority: "Priority",
  updated: "Last updated",
  created: "Created",
  manual: "Manual",
};
const PROPERTY_NAMES: Record<DisplayProperty, string> = {
  key: "Key",
  priority: "Priority",
  labels: "Labels",
  assignee: "Assignee",
  created: "Created",
  updated: "Updated",
};

export function DisplayMenu({ display, onChange }: { display: IssueDisplay; onChange: (next: IssueDisplay) => void }) {
  const changed = !isDefaultDisplay(display);
  const board = display.layout === "board";
  const toggleProperty = (p: DisplayProperty) => {
    const shown = new Set(display.properties);
    if (!shown.delete(p)) shown.add(p);
    onChange({ ...display, properties: PROPERTIES.filter((x) => shown.has(x)) });
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" aria-label={changed ? "Display (changed)" : "Display"} className="relative">
          <SlidersHorizontal aria-hidden />
          <span className="hidden xl:inline">Display</span>
          {changed && <span aria-hidden data-testid="display-changed" className="absolute -top-[3px] -right-[3px] size-[7px] rounded-full border border-sheet bg-ink" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>Layout</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={display.layout} onValueChange={(v) => onChange({ ...display, layout: v as IssueDisplay["layout"] })}>
          <DropdownMenuRadioItem value="list" onSelect={(e) => e.preventDefault()}>
            <List aria-hidden />
            List
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="board" onSelect={(e) => e.preventDefault()}>
            <Columns3 aria-hidden />
            Board
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Group by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={board ? "state" : display.groupBy} onValueChange={(v) => onChange({ ...display, groupBy: v as IssueDisplay["groupBy"] })}>
          {GROUP_BYS.map((g) => (
            <DropdownMenuRadioItem key={g} value={g} disabled={board && g !== "state"} onSelect={(e) => e.preventDefault()}>
              {GROUP_NAMES[g]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        {board && <p className="px-2 pb-1 text-xs text-ink-2">The board has one column per status.</p>}
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Order by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={effectiveOrder(display)} onValueChange={(v) => onChange({ ...display, orderBy: v as IssueDisplay["orderBy"] })}>
          {ordersFor(display.layout).map((o) => (
            <DropdownMenuRadioItem key={o} value={o} onSelect={(e) => e.preventDefault()}>
              {ORDER_NAMES[o]}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Properties</DropdownMenuLabel>
        {PROPERTIES.map((p) => (
          <DropdownMenuCheckboxItem key={p} checked={display.properties.includes(p)} onCheckedChange={() => toggleProperty(p)} onSelect={(e) => e.preventDefault()}>
            {PROPERTY_NAMES[p]}
          </DropdownMenuCheckboxItem>
        ))}
        {changed && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onChange({ ...DEFAULT_DISPLAY })}>Reset to default</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The list / board switch: two icon buttons in one hairline box, the current one pressed. */
export function LayoutSwitch({ display, onChange }: { display: IssueDisplay; onChange: (next: IssueDisplay) => void }) {
  const option = (layout: IssueDisplay["layout"], name: string, Icon: typeof List) => {
    const on = display.layout === layout;
    return (
      <button
        type="button"
        aria-pressed={on}
        aria-label={name}
        title={name}
        onClick={() => onChange({ ...display, layout })}
        className={cn(
          "grid size-8 place-items-center text-ink-2 outline-none transition-colors first:rounded-l-md last:rounded-r-md hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:size-11",
          on && "bg-selected text-ink hover:bg-selected",
        )}
      >
        <Icon aria-hidden className="size-4" />
      </button>
    );
  };
  return (
    <div role="group" aria-label="Layout" className="flex divide-x rounded-md border bg-field dark:bg-legend">
      {option("list", "List", List)}
      {option("board", "Board", Columns3)}
    </div>
  );
}
