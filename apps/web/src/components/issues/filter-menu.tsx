// The Filter menu (UI layout spec §2): structured clauses on status, assignee, priority and label, written into the
// query bar's text (Task 3.7: one filter model) as top-level clauses, `state: Todo, "In Progress"`, through
// `toggleClauseValue`. Values of a clause are alternatives; clauses combine. While the query does not parse, the
// menu cannot place a clause, so its values are disabled until the bar's error is fixed. "Include archived" adds
// server search's archived matches below the list (Task 3.6).
import type { Label, Member, Priority } from "@filigree/domain";
import type { Value } from "@filigree/query";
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
import {
  clauseValues,
  clearFilterClauses,
  filterCount,
  filterForms,
  hasClauseValue,
  PRIORITY_LABELS,
  PRIORITY_ORDER,
  queryAst,
  toggleClauseValue,
  type FilterField,
} from "@/lib/display";
import { entryLook, type StateEntry } from "@/lib/issue-groups";
import { swatchColor } from "@/lib/legend";
import { useWorkspace } from "@/lib/workspace-runtime";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

const FIELD_NAMES: Record<FilterField, string> = { state: "Status", assignee: "Assignee", priority: "Priority", label: "Label" };

export const FilterMenu = observer(function FilterMenu({
  query,
  onChange,
  states,
  members,
  labels,
  includeArchived,
  onIncludeArchived,
}: {
  /** The query bar's text. */
  query: string;
  onChange: (next: string) => void;
  /** The page's state entries, in workflow order. */
  states: readonly StateEntry[];
  members: readonly Member[];
  labels: readonly Label[];
  includeArchived: boolean;
  onIncludeArchived: (on: boolean) => void;
}) {
  const { store, user } = useWorkspace();
  const ast = queryAst(query);
  const active = filterCount(ast);
  const item = (field: FilterField, key: string, forms: Value[], content: ReactNode) => (
    <DropdownMenuCheckboxItem
      key={key}
      disabled={ast === null}
      checked={hasClauseValue(ast, field, forms)}
      onCheckedChange={() => onChange(toggleClauseValue(query, field, forms))}
      onSelect={(e) => e.preventDefault()}
    >
      {content}
    </DropdownMenuCheckboxItem>
  );
  const sub = (field: FilterField, children: ReactNode) => {
    const n = clauseValues(ast, field).length;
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
              filterForms.state(s.name),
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
            "none",
            filterForms.noAssignee(),
            <>
              <MemberAvatar name={null} className="size-5" />
              No assignee
            </>,
          ),
          ...members.map((m) =>
            item(
              "assignee",
              m.userId,
              filterForms.assignee(m.name, m.userId === user.id),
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
              filterForms.priority(p as Priority),
              <>
                <PriorityIcon priority={p} />
                {PRIORITY_LABELS[p]}
              </>,
            ),
          ),
        )}
        {sub("label", [
          item("label", "none", filterForms.noLabel(), <span className="text-ink-2">No label</span>),
          ...labels.map((l) =>
            item(
              "label",
              l.id,
              filterForms.label(l.name),
              <>
                <span aria-hidden className="mx-1 size-2 shrink-0 rounded-[1px]" style={{ background: swatchColor(l.color) }} />
                <span className="truncate">{l.name}</span>
              </>,
            ),
          ),
        ])}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem checked={includeArchived} onCheckedChange={(on) => onIncludeArchived(on)} onSelect={(e) => e.preventDefault()}>
          Include archived
        </DropdownMenuCheckboxItem>
        {active > 0 && <DropdownMenuItem onSelect={() => onChange(clearFilterClauses(query))}>Clear filters</DropdownMenuItem>}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});
