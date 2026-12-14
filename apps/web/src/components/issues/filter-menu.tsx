// The Filter menu (UI layout spec §2): structured clauses on status, assignee, priority and label, the
// same clauses the legend strip writes (one filter model; Phase 3 writes them as query text). Values of a
// clause are alternatives; clauses combine.
import type { Label, Member } from "@filigree/domain";
import { ListFilter } from "lucide-react";
import { observer } from "mobx-react-lite";
import type { ReactNode } from "react";
import { MemberAvatar } from "@/components/member-avatar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EMPTY_FILTER, filterValues, hasFilterValue, NONE, PRIORITY_LABELS, PRIORITY_ORDER, toggleFilterValue, type FilterField, type IssueFilter } from "@/lib/display";
import { entryLook, type StateEntry } from "@/lib/issue-groups";
import { swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

const FIELD_NAMES: Record<FilterField, string> = { state: "Status", assignee: "Assignee", priority: "Priority", label: "Label" };

export const FilterMenu = observer(function FilterMenu({
  filter,
  onChange,
  states,
  members,
  labels,
}: {
  filter: IssueFilter;
  onChange: (next: IssueFilter) => void;
  /** The page's state entries, in workflow order. */
  states: readonly StateEntry[];
  members: readonly Member[];
  labels: readonly Label[];
}) {
  const { store } = useWorkspace();
  const active = filter.clauses.reduce((n, c) => n + c.values.length, 0);
  const item = (field: FilterField, value: string, content: ReactNode) => (
    <DropdownMenuCheckboxItem
      key={value}
      checked={hasFilterValue(filter, field, value)}
      onCheckedChange={() => onChange(toggleFilterValue(filter, field, value))}
      onSelect={(e) => e.preventDefault()}
    >
      {content}
    </DropdownMenuCheckboxItem>
  );
  const sub = (field: FilterField, children: ReactNode) => {
    const n = filterValues(filter, field).length;
    return (
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          {FIELD_NAMES[field]}
          {n > 0 && <span className="ml-auto pl-2 text-xs font-bold tabular-nums">{n}</span>}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent className="max-h-80 w-56 overflow-y-auto">{children}</DropdownMenuSubContent>
      </DropdownMenuSub>
    );
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" aria-label={active > 0 ? `Filter, ${active} active` : "Filter"}>
          <ListFilter aria-hidden />
          <span className="hidden xl:inline">Filter</span>
          {active > 0 && <span className="font-bold tabular-nums">{active}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {sub(
          "state",
          states.map((s) =>
            item(
              "state",
              s.id,
              <>
                <StatusIcon category={s.category} {...entryLook(store, s)} />
                <span className="truncate">{s.name}</span>
              </>,
            ),
          ),
        )}
        {sub("assignee", [
          item(
            "assignee",
            NONE,
            <>
              <MemberAvatar name={null} className="size-5" />
              No assignee
            </>,
          ),
          ...members.map((m) =>
            item(
              "assignee",
              m.userId,
              <>
                <MemberAvatar name={m.name} image={m.image} className="size-5" />
                <span className="truncate">{m.name}</span>
              </>,
            ),
          ),
        ])}
        {sub(
          "priority",
          PRIORITY_ORDER.map((p) =>
            item(
              "priority",
              String(p),
              <>
                <PriorityIcon priority={p} />
                {PRIORITY_LABELS[p]}
              </>,
            ),
          ),
        )}
        {sub("label", [
          item("label", NONE, <span className="text-ink-2">No label</span>),
          ...labels.map((l) =>
            item(
              "label",
              l.id,
              <>
                <span aria-hidden className="mx-1 size-2 shrink-0 rounded-[1px]" style={{ background: swatchColor(l.color) }} />
                <span className="truncate">{l.name}</span>
              </>,
            ),
          ),
        ])}
        {active > 0 && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => onChange({ ...EMPTY_FILTER, text: filter.text })}>Clear filters</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
