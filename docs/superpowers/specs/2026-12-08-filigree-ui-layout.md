# Filigree UI Layout (starter)

2026-12-08 · Habib

**Status:** starter layout for Phases 1–2. Structure is settled here; the visual identity (type, colour, density, motion) is settled later in `DESIGN.md` (plan Task 2.0) and may restyle everything below without moving it.

**Reference:** the layout follows [Gateweave Track](https://github.com/gateweavehq/track) (commit `f630e06`, December 2026): see its [board](https://github.com/gateweavehq/track/blob/main/docs/images/board-light.webp) and [issue page](https://github.com/gateweavehq/track/blob/main/docs/images/issue-light.webp) screenshots. Track is **AGPL-3.0**. We take the layout only (where things sit and how they behave), described here in our own words. Filigree is MIT, so **no code, CSS, copy, icons or images are ever copied from Track**. Components are built on shadcn/ui (MIT), which Track also uses, so the parts match without copying.

## Mapping Track to Filigree

| Track | Filigree | Note |
|---|---|---|
| Team (key `ENG`, issues `ENG-1`) | **Project** (key `WEB`, issues `WEB-1`) | Our projects carry keys and workflow states |
| Project (groups issues across teams) | — | Not in our spec |
| Cycles, Proposals, Runs, Insights, Intake, Templates, Rules, Webhooks, GitHub | — | Not in our spec; leave room in the sidebar, build nothing |
| Inbox, My issues, Search, New issue, Settings | Same | Inbox arrives with notifications (Task 2.4) |
| Views (saved) | Saved searches (Task 3.7) | Listed in the sidebar under "Views" |
| Email + password sign-in | Google / GitHub only | Per spec: no passwords |

## Mode and principles

Operate surface: people come to finish a task. Familiar tracker patterns beat novelty; brand shows in precise details. Every screen draws from the local store (spec "Speed rules"), so **no loading spinners on navigation**: empty states and skeletons appear only on first load, before the snapshot lands.

## 1. App shell

```
┌──────────────┬──────────────────────────────────────────────────────────────┐
│ [A] Acme   ▾ │  Page header (56px)                                          │
│ ⌕ Search  ⌃K │──────────────────────────────────────────────────────────────│
│ ✎ New issue C│                                                              │
│ ▢ Inbox    3 │                                                              │
│ ◎ My issues  │                     Page content                             │
│ ⚙ Settings   │               (scrolls inside this pane only)                │
│              │                                                              │
│ Projects   + │                                                              │
│ WEB Website  │                                                              │
│ API Backend  │                                                              │
│              │                                                              │
│ Views        │                                                              │
│ ★ My bugs    │                                                              │
│──────────────│                                                              │
│ (Y) You      │                                                              │
│  ● Live   ⌨  │                                                              │
└──────────────┴──────────────────────────────────────────────────────────────┘
```

- **Full height** (`100dvh`), no page scroll; the sidebar and the content pane scroll on their own.
- **Sidebar: 240px** at ≥ 768px, with a right border. Below 768px it becomes a **256px drawer** over a dimmed backdrop, opened from a **48px top bar** (menu button + workspace name).
- **Sidebar top:** workspace switcher (avatar initial + name + chevron → menu: other workspaces, create workspace, account settings, sign out).
- **Primary nav** (32px rows, icon + label, shortcut hint right-aligned): Search (`Ctrl/⌘ K`, opens the command palette), New issue (`C`), Inbox (unread count), My issues, Settings. Active row: filled background, medium weight.
- **Projects section:** heading + "+" (admins). Each row: key in tabular numerals (fixed 36px column) + name. Only projects the user can see. Opening a project goes to its issue list.
- **Views section** (Phase 3): saved searches, private ones first.
- **Sidebar footer:** avatar + name + **sync status** (`Live` green dot · `Syncing` · `Offline — n changes waiting` amber · `Reconnecting`) + keyboard-shortcuts button (`?`).

## 2. Page header (all list/board pages)

```
 Website  WEB  128      [ Filter issues…            ]  [Filter] [Display] [☰|▦]  [+ New issue]
```

- Left: page title, project key chip, issue count (of the current filter).
- Filter box: Phase 2 matches titles as you type; Phase 3 turns it into the query bar (CodeMirror, Task 3.7). The **Filter** menu adds structured clauses (state, assignee, priority, label) and from Phase 3 writes them as query text, so there is one filter model.
- **Display** menu: layout (list / board), group by (state · assignee · priority · label · none), order by (priority · updated · created · manual on board), properties shown on rows/cards (key, priority, labels, assignee, created, updated). Saved per view in the local store. The button shows a dot when it differs from the default.
- Layout switch: list / board icon toggle.
- **New issue**: the one primary button on the page. Opens the create dialog with this project preselected.
- Below 768px: title row + one icon row; the filter box collapses to an icon.
- Header tools (filter box, Filter, Display, layout switch) sit inline with the title from 1024px. Below 1024px they take their own row.
- Manual order exists on the board only. The list has no manual order, and its Display menu does not offer it.

## 3. List view

```
 ▾ ◌ In Progress  3                                                        +
 ─────────────────────────────────────────────────────────────────────────────
  ⚠  WEB-1   ◌  Login button does nothing in Safari                 ●Bug   Dec 2  (AR)
  ▂▄ WEB-3   ◌  Add CSV export to the reports page                  ●Feat  Dec 1  (BC)
```

- **Row: 40px**, one line, bottom border, virtualized (Task 2.5). Left to right: priority icon (click → picker) · key (tabular numerals, 64px, hidden < 640px) · status icon (click → picker) · title (truncates; the whole row links to the issue) · label chips (max 2, then `+n`; ≥ 1024px) · created date (≥ 768px) · assignee avatar (click → picker).
- **Group header row** per group: collapse chevron, status icon + name, count, "+" to create in that group. Sticky while its rows scroll.
- **Selection:** `J`/`K` move a focus ring; `X` toggles a checkbox that appears on hover/focus; `Shift`-click selects a range. With a selection, a **bulk bar** floats at the bottom: count, status, assignee, priority, labels, delete, clear. A bulk change of ≤ 50 issues is one transaction (spec limit per transaction); more goes through the bulk-edit Workflow (Task 4.6).
- Pickers open on the row without navigating; changes are optimistic.

## 4. Board view

```
 ◌ Backlog 4      +   ○ Todo 3        +   ◌ In Progress 3  +   ◉ In Review 1   +
 ┌────────────────┐   ┌────────────────┐   ┌────────────────┐
 │ ◌ WEB-7    (AR)│   │ ○ WEB-2    (AR)│   │ ◌ WEB-1    (AR)│
 │ Dark mode for  │   │ Image upload   │   │ Login button   │
 │ settings page  │   │ times out…     │   │ does nothing…  │
 │ ▂▄ ●Feat ●Sec  │   │ ⚠ ●Bug         │   │ ⚠ ●Bug         │
 └────────────────┘   └────────────────┘   └────────────────┘
```

- One column per workflow state, in state order: **fixed 320px wide**, 16px gap, horizontal scroll for the board, vertical scroll per column (virtualized).
- Column header: status icon, name, count, "+" (create in that state).
- **Card:** row 1 status icon + key (tabular numerals) + assignee avatar (right). Row 2 title, max 2 lines. Row 3 priority icon + label chips. Hidden properties follow the Display menu.
- **Drag and drop** between columns changes state (one `issue.update`); within a column it sets manual order (adds a `sort_order` field: plan Task 2.5). Keyboard alternative: focus a card, `S` to change state.

## 5. Issue page

```
 Website › WEB-1                                              [Subscribe] [⋯] [🗑]
┌─────────────────────────────────────────────────────┬──────────────────────────┐
│ Login button does nothing in Safari                 │ Status     ◌ In Progress │
│                                                     │ Priority   ⚠ Urgent      │
│ Description (markdown, edit in place)               │ Assignee   (AR) Ana R.    │
│                                                     │ Project    WEB Website   │
│ [📎 Attach]                                         │ Labels     ●Bug  +       │
│ ─────────────────────────────────────────────────── │                          │
│ Activity                                            │ Created by    Ben C.      │
│ + Ben created the issue · 2h                        │ Created       2h ago     │
│ ◌ Ana moved to In Progress · 1h                     │ Updated       5m ago     │
│ ┌ (AR) Ana · 1h ─────────────────────────────── ⋯ ┐ │                          │
│ │ Happens on Safari 18 only. On it.               │ │                          │
│ └─────────────────────────────────────────────────┘ │                          │
│ ┌ Leave a comment…                                ┐ │                          │
│ └─────────────────────────────────── Ctrl+Enter ─┘ │                          │
└─────────────────────────────────────────────────────┴──────────────────────────┘
```

- **Header bar:** breadcrumb (project → key, key in tabular numerals), then actions right: Subscribe, overflow menu (copy link, copy key, archive), delete (soft, to trash).
- **Main column:** max 768px of text width, centred in the remaining space. Title edits in place (Enter saves, Esc cancels). Description is markdown with edit-in-place; attachments listed under it. **Activity** interleaves field changes (one line each, icon + actor + change + relative time) with comments (cards with author, time, overflow menu: edit, copy link). Comment box at the bottom, `Ctrl/⌘ Enter` to send.
- **Agent edits** show the actor as "Ana Ruiz (via Claude Code)" in activity and comments, with a small agent badge.
- **Properties panel:** **288px**, left border, at ≥ 1024px; below that it moves above the activity as a two-column grid. Rows: label (muted, fixed column) + value control that opens a picker in place. Fields: Status, Priority, Assignee, Project, Labels. Then muted metadata: Created by, Created, Updated.
- **Pending state:** a field whose change hasn't been confirmed shows no spinner; a rejected change reverts and raises a toast ("You don't have permission to change this issue").
- A newly created issue shows its key as `WEB-?` until the server assigns it (Review Focus 5).

## 6. Overlays

- **Command palette** (`Ctrl/⌘ K`): one input; groups Issues (key or title match, local), Navigation (projects, inbox, my issues, settings), Actions (new issue, change state/assignee/priority of the focused issue). Centered, 640px wide, opens in under one frame.
- **Create issue dialog** (`C`): title, description, then a row of property chips (project, status, priority, assignee, labels); `Ctrl/⌘ Enter` creates; "Create more" toggle keeps it open.
- **Shortcuts dialog** (`?`): lists every shortcut by area.
- **Toasts** bottom-right (bottom-centre on phones): sync rejections, undo for delete/archive ("Moved WEB-7 to trash · Undo").

## 7. Other screens

- **Sign-in:** centered card; product name; one button per configured provider ("Continue with Google", "Continue with GitHub"); nothing else.
- **No workspace yet:** create-workspace form (name, URL slug, first project key + name).
- **Invite accept:** workspace name, inviter, role, "Join workspace" (signs in first if needed).
- **Inbox:** list of notifications (same 40px row anatomy: actor avatar, issue key + title, what happened, time); unread bold; `E` marks read; opening one shows the issue on the right at ≥ 1024px.
- **My issues:** list view of issues assigned to me across projects, tabs Assigned · Created · Subscribed.
- **Settings:** left sub-nav inside the content pane (Workspace, Members, Projects, Labels, Connected agents, Import / Export, Account); each page a single column, max 640px.
- **Trash:** list of deleted issues with Restore.
- **Empty states:** one sentence + the one action that fills the screen ("No issues in Website yet · New issue").

## 8. Visual identity

The look is set in [`DESIGN.md`](../../../DESIGN.md) (repo root): the Survey Sheet, Filigree's own visual world (plan Task 2.0). Its tokens live in `apps/web/src/index.css`; light and dark still follow `prefers-color-scheme`. The starter defaults that stood here (shadcn/ui's neutral palette, radius 0.5rem, the system font stack) are retired. The structure in §1–§7 is unchanged.

## 9. Accessibility floor (applies now)

Every icon-only control has an accessible name; every picker is keyboard-operable (Radix); focus is always visible; rows and cards are links (the title is the accessible name, the key is read first); colour is never the only signal for status or priority (icon shape differs); rows are 40px; in-row controls (checkbox, pickers) have a hit area of ≥ 24px (WCAG 2.5.8 AA; 32px would overlap at 27px spacing); targets on touch are ≥ 44px.
