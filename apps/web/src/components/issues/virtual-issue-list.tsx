// The issue list (UI layout spec §3), virtualized with TanStack Virtual: 40px rows (44px on coarse
// pointers), 34px group bands that stick while their rows scroll, overscan 10 (from the frame after the
// list first draws). Only the rows in view are in the DOM, so a 10,000-issue project renders a few dozen.
// Groups come from `groupIssues` as ids; each row reads its own issue from the store.
import { defaultRangeExtractor, observeElementRect, useVirtualizer, type Range, type Rect } from "@tanstack/react-virtual";
import { ChevronDown, Plus } from "lucide-react";
import { reaction } from "mobx";
import { observer } from "mobx-react-lite";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import { MemberAvatar } from "@/components/member-avatar";
import { overlayOpen } from "@/components/shortcuts";
import { Button } from "@/components/ui/button";
import type { IssueDisplay, IssueGroup } from "@/lib/display";
import { swatchColor } from "@/lib/legend";
import type { Selection } from "@/lib/selection";
import { useMediaQuery } from "@/lib/use-media-query";
import { useWorkspace } from "@/lib/workspace-runtime";
import { cn } from "@/lib/utils";
import { bulkBarSpace } from "./bulk-bar";
import { IssueRow, ROW_GRID, rowGrid } from "./issue-row";
import { PriorityIcon } from "./priority-icon";
import { StatusIcon } from "./status-icon";

/** Rows and group bands (DESIGN.md: 40px and 34px; 44px on coarse pointers). */
const ROW_PX = 40;
const GROUP_PX = 34;
const TOUCH_PX = 44;
export const OVERSCAN = 10;

type Item = { kind: "group"; group: IssueGroup } | { kind: "row"; id: string; groupId: string };

/** The scroll area's size the last time a list measured it. */
let lastRect: Rect | null = null;

/** The groups as the list's flat items, and what the list derives from them, in one pass. */
interface Flat {
  items: Item[];
  /** Each item's virtualizer key. */
  keys: string[];
  /** The bands' indexes, in order. */
  headerIndexes: number[];
  /** Each row's position among the rows (bands left out), for `aria-posinset`, by item index. */
  positions: Map<number, number>;
  /** The issues as shown (J/K's order), and every issue the filter holds (a collapsed group's too); each once. */
  shown: string[];
  present: string[];
}

function flatten(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): Flat {
  const items: Item[] = [];
  const keys: string[] = [];
  const headerIndexes: number[] = [];
  const positions = new Map<number, number>();
  for (const group of groups) {
    if (headers) {
      headerIndexes.push(items.length);
      keys.push(`g:${group.groupId}`);
      items.push({ kind: "group", group });
    }
    if (collapsed.has(group.groupId)) continue;
    for (const id of group.issueIds) {
      positions.set(items.length, positions.size + 1);
      keys.push(`r:${group.groupId}:${id}`);
      items.push({ kind: "row", id, groupId: group.groupId });
    }
  }
  // An issue in two label groups counts once.
  const shown = [...new Set(items.flatMap((item) => (item.kind === "row" ? [item.id] : [])))];
  const present = [...new Set(groups.flatMap((g) => g.issueIds))];
  return { items, keys, headerIndexes, positions, shown, present };
}

/**
 * `flatten` with nothing collapsed, kept per groups array: the page's list view (list-view.ts) hands the same
 * groups back until the store or the page's settings change, so opening a list again rebuilds nothing (Task 2.8).
 */
const flatCache = new WeakMap<readonly IssueGroup[], { headers: boolean; flat: Flat }>();

function flatOf(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): Flat {
  if (collapsed.size > 0) return flatten(groups, collapsed, headers);
  const hit = flatCache.get(groups);
  if (hit !== undefined && hit.headers === headers) return hit.flat;
  const flat = flatten(groups, collapsed, headers);
  flatCache.set(groups, { headers, flat });
  return flat;
}

/** What the page can ask of the list: the legend strip's jump. */
export interface VirtualIssueListHandle {
  /** Expands the group, scrolls its band to the top (instantly) and focuses its collapse button. */
  jumpTo(groupId: string): void;
}

/** The symbol before a group's name: the state's, the priority's, the assignee's avatar, the label's swatch. */
const GroupSymbol = observer(function GroupSymbol({ group }: { group: IssueGroup }) {
  const { store } = useWorkspace();
  if (group.category !== undefined) return <StatusIcon category={group.category} className="size-[15px]" />;
  if (group.priority !== undefined) return <PriorityIcon priority={group.priority} className="size-[15px]" />;
  if (group.groupId.startsWith("assignee:")) {
    const member = store.members.get(group.groupId.slice("assignee:".length));
    return <MemberAvatar name={member?.name ?? null} image={member?.image ?? null} className="size-4" />;
  }
  if (group.groupId.startsWith("label:")) {
    const label = store.labels.get(group.groupId.slice("label:".length));
    return label ? (
      <span aria-hidden className="mx-1 size-2 rounded-[1px]" style={{ background: swatchColor(label.color) }} />
    ) : (
      <span aria-hidden className="mx-1 size-2 rounded-[1px] border border-ink-3" />
    );
  }
  return <span aria-hidden />;
});

/**
 * A sticky group band, on the rows' grid: the collapse button over the checkbox and priority (and key)
 * columns, the symbol over the status column, the name and count over the titles, and "+" (a state group)
 * at the end.
 */
function GroupBand({
  group,
  collapsed,
  onToggle,
  onNewIssue,
}: {
  group: IssueGroup;
  collapsed: boolean;
  onToggle: () => void;
  onNewIssue: ((group: IssueGroup) => void) | undefined;
}) {
  return (
    <div data-group-id={group.groupId} className={cn(ROW_GRID, "h-group items-center border-b bg-group pr-2 pointer-coarse:h-touch")}>
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-label={`${collapsed ? "Expand" : "Collapse"} ${group.label}`}
        onClick={onToggle}
        className="col-[1/status-start] -ml-1.5 grid size-7 place-items-center rounded-md text-ink-2 outline-none hover:bg-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring pointer-coarse:size-11"
      >
        <ChevronDown aria-hidden className={cn("size-3.5 transition-transform", collapsed && "-rotate-90")} />
      </button>
      <span className="col-[status] flex justify-center">
        <GroupSymbol group={group} />
      </span>
      <div className="col-[title-start/-1] flex min-w-0 items-center gap-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-bold">
          <span className="truncate">{group.label}</span>
          <span className="font-normal text-ink-2 tabular-nums">{group.issueIds.length}</span>
        </h2>
        {onNewIssue !== undefined && group.category !== undefined && (
          <Button variant="ghost" size="icon-sm" aria-label={`New issue in ${group.label}`} onClick={() => onNewIssue(group)} className="ml-auto text-ink-2">
            <Plus aria-hidden />
          </Button>
        )}
      </div>
    </div>
  );
}

export const VirtualIssueList = observer(function VirtualIssueList({
  groups,
  display,
  selection,
  label,
  onNewIssue,
  handle,
}: {
  groups: IssueGroup[];
  display: IssueDisplay;
  selection: Selection;
  /** The list's accessible name ("Issues in Website"). */
  label: string;
  /** "+" on a state group's band. */
  onNewIssue?: (group: IssueGroup) => void;
  handle?: Ref<VirtualIssueListHandle>;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const coarse = useMediaQuery("(pointer: coarse)");
  const headers = display.groupBy !== "none";

  const flat = useMemo(() => flatOf(groups, collapsed, headers), [groups, collapsed, headers]);
  const { items, keys, headerIndexes, positions } = flat;
  const rowCount = positions.size;

  // The issues as shown, for J/K and range selection, and every issue the filter holds, which a selection keeps.
  useEffect(() => selection.setOrder(flat.shown, flat.present), [flat, selection]);

  const activeHeader = useRef(0);
  const rangeExtractor = useCallback(
    (range: Range) => {
      // The band of the group at the top stays rendered (and sticks) while its rows scroll under it.
      activeHeader.current = [...headerIndexes].reverse().find((i) => range.startIndex >= i) ?? -1;
      const indexes = new Set(defaultRangeExtractor(range));
      if (activeHeader.current >= 0) indexes.add(activeHeader.current);
      return [...indexes].sort((a, b) => a - b);
    },
    [headerIndexes],
  );

  // Read here, so the list re-renders when the bulk bar comes, goes or wraps, not on every selection change.
  const barSpace = bulkBarSpace.get();
  // The first frame draws the rows in view only; the overscan follows right after it (Task 2.8: a page change
  // fits in one frame, and the rows out of view are not part of what the user sees change).
  const [overscan, setOverscan] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const frame = requestAnimationFrame(() => (timer = setTimeout(() => setOverscan(OVERSCAN))));
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, []);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => (coarse ? TOUCH_PX : items[i]?.kind === "group" ? GROUP_PX : ROW_PX),
    getItemKey: (i) => keys[i]!,
    // The list's size when it was last shown, so a list opened again renders its rows in its first pass
    // instead of rendering none, measuring and rendering again (Task 2.8: one frame).
    initialRect: lastRect ?? { width: window.innerWidth, height: window.innerHeight },
    observeElementRect: (instance, cb) =>
      observeElementRect(instance, (rect) => {
        lastRect = rect;
        cb(rect);
      }),
    overscan,
    rangeExtractor,
    // A row scrolled to the top stops under the sticky group band, not behind it; one scrolled to the bottom
    // stops above the bulk bar, and the list's end gets the bar's room so its last row can clear it too.
    scrollPaddingStart: headers ? (coarse ? TOUCH_PX : GROUP_PX) : 0,
    scrollPaddingEnd: barSpace,
    paddingEnd: barSpace,
  });
  useEffect(() => virtualizer.measure(), [coarse, virtualizer]);

  // J/K (shortcuts.ts) moved the focus: scroll its row in (it may not be rendered yet) and focus its link, so
  // Enter opens it and assistive tech reads it.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(
    () =>
      reaction(
        () => selection.revealRequest,
        () => {
          const id = selection.focusedId;
          const index = id === null ? -1 : itemsRef.current.findIndex((item) => item.kind === "row" && item.id === id);
          if (id === null || index < 0) return;
          virtualizer.scrollToIndex(index, { align: "auto" });
          const focus = (tries: number) => {
            const link = scroller.current?.querySelector<HTMLElement>(`[data-issue-id="${CSS.escape(id)}"] a[href]`);
            // Never from under an overlay opened meanwhile (Mod+K straight after J).
            if (overlayOpen()) return;
            if (link) link.focus({ preventScroll: true });
            else if (tries > 0) requestAnimationFrame(() => focus(tries - 1));
          };
          requestAnimationFrame(() => focus(5));
        },
      ),
    [selection, virtualizer],
  );

  const toggle = (groupId: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (!next.delete(groupId)) next.add(groupId);
      return next;
    });

  const pendingJump = useRef<string | null>(null);
  const [jumpTick, setJumpTick] = useState(0);
  useImperativeHandle(
    handle,
    () => ({
      jumpTo(groupId) {
        pendingJump.current = groupId;
        if (collapsed.has(groupId)) {
          setCollapsed((c) => {
            const next = new Set(c);
            next.delete(groupId);
            return next;
          });
        } else {
          setJumpTick((t) => t + 1);
        }
      },
    }),
    [collapsed],
  );
  // After the expand (or at once), scroll the band to the top and focus its visible collapse button.
  useEffect(() => {
    const groupId = pendingJump.current;
    if (groupId === null) return;
    pendingJump.current = null;
    // A group the list does not show (another grouping, or no issues under the other clauses): no jump, and
    // none left pending to steal the focus when it appears later.
    const index = items.findIndex((item) => item.kind === "group" && item.group.groupId === groupId);
    if (index < 0) return;
    // Instant: the jump is a state change, not motion.
    virtualizer.scrollToIndex(index, { align: "start" });
    const focus = (tries: number) => {
      const band = scroller.current?.querySelector<HTMLElement>(`[data-group-id="${CSS.escape(groupId)}"]`);
      // The first visible button: below 640px the band's first collapse button is display:none.
      const target = band ? [...band.querySelectorAll<HTMLElement>("button[aria-expanded]")].find((b) => b.offsetParent !== null) : undefined;
      if (target) target.focus({ preventScroll: true });
      else if (tries > 0) requestAnimationFrame(() => focus(tries - 1));
    };
    requestAnimationFrame(() => focus(5));
  }, [items, jumpTick, virtualizer]);

  const grid = useMemo(() => rowGrid(display.properties), [display.properties]);
  const virtualItems = virtualizer.getVirtualItems();

  return (
    <div
      ref={scroller}
      role="region"
      aria-label={label}
      // The same room for the browser's own scrolling into view (Tab onto a row).
      style={{ scrollPaddingTop: headers ? (coarse ? TOUCH_PX : GROUP_PX) : 0, scrollPaddingBottom: barSpace }}
      className="relative min-h-0 flex-1 overflow-y-auto [overflow-anchor:none]"
    >
      {/* The column grid's variables, set once here: every row and band inherits them. */}
      <div role="list" className="relative w-full" style={{ ...grid, height: virtualizer.getTotalSize() }}>
        {virtualItems.map((v) => {
          const item = items[v.index];
          if (item === undefined) return null;
          const sticky = item.kind === "group" && v.index === activeHeader.current;
          return (
            <div
              key={v.key}
              data-index={v.index}
              {...(item.kind === "row" ? { role: "listitem", "aria-setsize": rowCount, "aria-posinset": positions.get(v.index) } : {})}
              className={cn("left-0 w-full", sticky ? "sticky top-0 z-20" : "absolute top-0", item.kind === "group" && !sticky && "z-10")}
              style={sticky ? { height: v.size } : { height: v.size, transform: `translateY(${v.start}px)` }}
            >
              {item.kind === "group" ? (
                <GroupBand group={item.group} collapsed={collapsed.has(item.group.groupId)} onToggle={() => toggle(item.group.groupId)} onNewIssue={onNewIssue} />
              ) : (
                <IssueRow issueId={item.id} properties={display.properties} selection={selection} />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
});

/** The caps column header over the list, on the rows' grid. */
export function ColumnHeader({ properties }: { properties: IssueDisplay["properties"] }) {
  const has = (p: IssueDisplay["properties"][number]) => properties.includes(p);
  return (
    <div aria-hidden style={rowGrid(properties)} className={cn(ROW_GRID, "caps hidden h-7 items-center border-b md:grid")}>
      <span />
      {has("priority") && <span />}
      {has("key") && <span>Ref</span>}
      <span />
      <span>Title</span>
      {has("created") && <span className="text-right">Created</span>}
      {has("updated") && <span className="text-right">Updated</span>}
      {has("assignee") && <span />}
    </div>
  );
}
