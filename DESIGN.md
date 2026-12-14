---
name: Filigree
description: A self-hosted, local-first issue tracker set as a survey sheet, where one legend gives every state, priority, label and project one colour and one symbol.
colors:
  sheet: "#fafaf6"
  legend: "#efefe8"
  field: "#ffffff"
  ink: "#1e1e1c"
  ink-2: "#686864"
  ink-3: "#85857f"
  rule: "rgb(30 30 28 / 0.12)"
  water: "#2b7bb9"
  water-text: "#24699f"
  wood: "#4e8f3a"
  contour: "#b5652a"
  urgent: "#b0361f"
  ochre: "#9a6f0a"
  hover: "rgb(30 30 28 / 0.04)"
  selected: "rgb(43 123 185 / 0.1)"
  group: "#f2f2ed"
  scrim: "rgb(30 30 28 / 0.32)"
  status-canceled: "#7d7d78"
  label-grey: "#76766f"
  label-red: "#c0402b"
  label-orange: "#c2611a"
  label-amber: "#a07400"
  label-olive: "#6b7720"
  label-green: "#3e8838"
  label-teal: "#1c7f76"
  label-blue: "#35598f"
  label-brown: "#8e5b34"
  label-rose: "#be416c"
  night-sheet: "#15181b"
  night-legend: "#1c2024"
  night-ink: "#ecece6"
  night-ink-2: "#a3a6a4"
  night-ink-3: "#868a89"
  night-rule: "rgb(236 236 230 / 0.12)"
  night-water: "#5aa3db"
  night-wood: "#6fb35a"
  night-contour: "#d08a4e"
  night-urgent: "#e0614a"
  night-ochre: "#d8ae4a"
  night-hover: "rgb(236 236 230 / 0.04)"
  night-selected: "rgb(90 163 219 / 0.15)"
  night-group: "#1b1e21"
  night-scrim: "rgb(0 0 0 / 0.55)"
  night-status-unstarted: "#b4b7b4"
  night-status-canceled: "#787d7d"
  night-label-grey: "#a3a39b"
  night-label-red: "#ec6a55"
  night-label-orange: "#ee8a45"
  night-label-amber: "#ddb03a"
  night-label-olive: "#b0bd52"
  night-label-green: "#72bc64"
  night-label-teal: "#4dbcaf"
  night-label-blue: "#86a6da"
  night-label-brown: "#c49068"
  night-label-rose: "#ea7ba0"
typography:
  headline:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 700
    lineHeight: "1.875rem"
  title:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "1.1875rem"
    fontWeight: 700
    lineHeight: "1.5rem"
  body-long:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.6
  markdown-h2:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 700
    lineHeight: 1.25
  name:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "0.9375rem"
    fontWeight: 600
  body:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "0.875rem"
    fontWeight: 400
    lineHeight: "1.25rem"
  label:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 400
    lineHeight: "1rem"
  key:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 600
    lineHeight: "1rem"
    letterSpacing: "0.03em"
    fontFeature: "tnum"
  caps:
    fontFamily: "Source Sans 3 Variable, Source Sans 3, system-ui, -apple-system, Segoe UI, Roboto, sans-serif"
    fontSize: "0.65625rem"
    fontWeight: 700
    lineHeight: "1rem"
    letterSpacing: "0.14em"
  code:
    fontFamily: "ui-monospace, SF Mono, Cascadia Mono, Segoe UI Mono, Menlo, Consolas, monospace"
    fontSize: "0.85em"
    fontWeight: 400
  code-block:
    fontFamily: "ui-monospace, SF Mono, Cascadia Mono, Segoe UI Mono, Menlo, Consolas, monospace"
    fontSize: "0.8125rem"
    fontWeight: 400
    lineHeight: 1.55
rounded:
  mark: "2px"
  box: "3px"
  avatar: "9999px"
spacing:
  gutter: "16px"
  column-header: "28px"
  nav: "32px"
  group: "34px"
  row: "40px"
  strip: "40px"
  touch: "44px"
  topbar: "48px"
  header: "56px"
  key-sm: "36px"
  key: "64px"
  sidebar: "240px"
  drawer: "256px"
  panel: "288px"
  column: "320px"
  palette: "640px"
  text: "768px"
components:
  button-primary:
    backgroundColor: "{colors.water}"
    textColor: "{colors.field}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    height: "36px"
    padding: "0 10px"
  button-outline:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    height: "36px"
    padding: "0 10px"
  button-ghost:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    height: "36px"
  button-ghost-hover:
    backgroundColor: "{colors.hover}"
  input:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.box}"
    height: "36px"
    padding: "4px 10px"
  list-row:
    backgroundColor: "{colors.sheet}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    height: "{spacing.row}"
    padding: "0 16px"
  list-row-hover:
    backgroundColor: "{colors.hover}"
  list-row-focus:
    backgroundColor: "{colors.selected}"
  group-header:
    backgroundColor: "{colors.group}"
    textColor: "{colors.ink}"
    height: "{spacing.group}"
  nav-row:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    height: "{spacing.nav}"
  sync-status:
    textColor: "{colors.ink-2}"
    typography: "{typography.label}"
  sync-status-unsaved:
    textColor: "{colors.ink}"
    typography: "{typography.label}"
  label-chip:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.box}"
    height: "20px"
    padding: "0 6px"
  agent-badge:
    textColor: "{colors.ink-2}"
    rounded: "{rounded.box}"
    height: "18px"
    padding: "0 5px"
  page-header:
    backgroundColor: "{colors.sheet}"
    typography: "{typography.title}"
    height: "{spacing.header}"
    padding: "0 16px"
  checkbox:
    backgroundColor: "{colors.field}"
    rounded: "{rounded.mark}"
    size: "14px"
  checkbox-checked:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.sheet}"
    rounded: "{rounded.mark}"
    size: "14px"
  board-column:
    backgroundColor: "{colors.group}"
    rounded: "{rounded.box}"
    width: "{spacing.column}"
  board-card:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    padding: "10px 12px"
  bulk-bar:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.box}"
    padding: "8px 8px 8px 12px"
  palette:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink}"
    rounded: "{rounded.box}"
    width: "{spacing.palette}"
  palette-input:
    textColor: "{colors.ink}"
    typography: "{typography.body-long}"
    height: "48px"
    padding: "0 16px"
  palette-group:
    textColor: "{colors.ink-2}"
    typography: "{typography.caps}"
    height: "{spacing.column-header}"
    padding: "0 12px 4px"
  palette-row:
    textColor: "{colors.ink}"
    typography: "{typography.body}"
    rounded: "{rounded.mark}"
    height: "{spacing.row}"
    padding: "0 12px"
  palette-row-active:
    backgroundColor: "rgb(30 30 28 / 0.07)"
  key-cap:
    backgroundColor: "{colors.field}"
    textColor: "{colors.ink-2}"
    typography: "{typography.key}"
    rounded: "{rounded.box}"
    height: "20px"
    padding: "0 4px"
  switch:
    backgroundColor: "{colors.field}"
    rounded: "{rounded.box}"
    width: "32px"
    height: "18px"
  switch-checked:
    backgroundColor: "{colors.ink}"
    rounded: "{rounded.box}"
    width: "32px"
    height: "18px"
---

# Design System: Filigree

## Overview

**Creative North Star: "The Survey Sheet"**

The workspace reads like a survey sheet. One fixed legend gives every workflow state, priority, label and project exactly one colour and one symbol, and a key such as `API-12` finds an issue the way a grid reference finds a place. Light is the sheet: a warm off-white ground, a slightly darker legend panel on the left, near-black ink and hairline rules. Dark is the night edition of the same sheet: the same legend, inks lightened for a dark ground. Both follow `prefers-color-scheme`; there is no theme switch.

The system is dense and quiet because the product is kept open all day and must feel as fast as it is. Rows are 40px, labels are small, and colour is spent only where it carries meaning from the legend. Decoration that suggests slowness is refused: no gradients, no glass or backdrop blur, no shadows on anything that sits on the sheet, no load choreography. It also refuses the category default of grey chrome with one violet accent: there is no violet anywhere.

Values live in `apps/web/src/index.css` (the world's own names first, then the shadcn/ui semantic names mapped onto them). The server-rendered refusal page in `apps/worker/src/auth/oauth.ts` repeats the same values literally, light and dark; keep the two in step.

**Key Characteristics:**
- One face, Source Sans 3, self-hosted; keys in the same sans with tabular numerals.
- One meaning per colour: water blue acts, wood green is done, contour brown is high, red-brown is urgent, ochre is in progress.
- Every state and priority is a shape as well as a colour.
- Hairline rules and tonal grounds carry structure; shadows exist only on floating overlays.
- A 3px radius on every box, 2px on the smallest marks; avatars are the only circles.
- A double neat-line (two hairlines 2px apart) along the top of the work area.

## Colors

A warm paper-and-ink neutral set with five map inks, each holding exactly one meaning, and ten label keys that only ever appear as swatches.

### Primary
- **Water Blue** (water): selection, the focus ring, links, the caret and the one primary action per screen ("New issue"). White text on it in light; sheet-coloured text on it in the night edition.
- **Water as Text** (water-text): water set as small text, such as links and the link button, because water itself falls below 4.5:1 as text on the sheet. In the night edition it equals night-water.

### Secondary (the legend's inks)
- **Woodland Green** (wood): completed states and the Live sync dot; the success toast icon.
- **Contour Brown** (contour): high priority only.
- **Survey Red-Brown** (urgent): urgent priority, destructive actions, errors, the rejected-change toast icon.
- **Ochre** (ochre): in-progress states, the waiting sync status, the warning toast icon.

### Neutral
- **Sheet** (sheet): the work area ground; the page background.
- **Legend Panel** (legend): the sidebar, the mobile top bar and other side panels. In the night edition it is also the ground of cards, popovers, menus and toasts.
- **Field** (field): raised fields on the light sheet: inputs, chips, outline buttons, menus, dialogs, cards, toasts. In the night edition fields sit on the ground (field = night-sheet) and are separated by their rule.
- **Ink** (ink): all primary text.
- **Ink 2** (ink-2): secondary text, meta, dates, counts, keys in rows, `caps` labels, kbd hints. At least 4.5:1 on sheet and legend.
- **Ink 3** (ink-3): symbols and boundaries only, never text. At least 3:1. Also the control boundary (`--control`, used by `--input`) for inputs, textareas and checkboxes, in both editions.
- **Rule** (rule): every hairline: borders, row dividers, card edges, chip edges.
- **Hover Tint** (hover), **Selected Tint** (selected), **Group Band** (group, opaque), **Scrim** (scrim, no blur): interaction grounds described under Components.

### Status categories
Five categories, always a 16px line symbol and a colour (`StatusIcon`):

| Category | Symbol | Light | Night |
|---|---|---|---|
| backlog | dashed circle | ink-3 | night-ink-3 |
| unstarted | open circle | ink-2 | night-status-unstarted |
| started | circle, wedge filled from 12 o'clock clockwise by the state's place in the flow | ochre | night-ochre |
| completed | circle with a check | wood | night-wood |
| canceled | circle with a cross | status-canceled | night-status-canceled |

In-progress states are an ochre circle whose fill grows with the state's place in the flow: one in-progress state is half filled, three are a quarter, a half and three quarters (In Progress, Review, Feedback). They differ by fill only; contour stays reserved for high priority.

Work order for groups is started, unstarted, backlog, completed, canceled.

### Priority
Five levels (0 none, 1 urgent, 2 high, 3 medium, 4 low), always a 16px shape and a colour (`PriorityIcon`):

| Priority | Shape | Colour |
|---|---|---|
| none | three short dashes | ink-3 |
| low | three rising bars, the first strong, the other two at 28% opacity | ink-2 |
| medium | three rising bars, the first two strong | ink-2 |
| high | all three bars strong | contour |
| urgent | its own mark: a filled 12px square (2px radius) with an exclamation mark cut out (an SVG mask), so whatever lies beneath shows through | urgent |

### Labels
Ten label keys, in this order: `grey red orange amber olive green teal blue brown rose`. `LABEL_KEYS` in `apps/web/src/lib/legend.ts` holds the list; Task 2.1 mirrors it as `LABEL_COLORS` in `@filigree/domain`. Light values are the `label-*` tokens and night values the `night-label-*` tokens. Project swatches draw from the same keys minus grey (`PROJECT_COLORS`): each project stores one (`projects.color`), chosen in the new project dialog and in Settings → Projects with the legend swatches as a radio group (the chosen one ringed in water, its name written beside), and a new project defaults to the first key no active project shows. A project from before Task 2.2 has none and shows a stable hash of its id (`projectSwatch`).

### Named Rules
**The One Meaning Rule.** A legend colour means one thing everywhere. Contour brown is high priority, so in-progress is ochre; water is the only action and selection colour. Never borrow a legend ink for decoration.

**The Shape-and-Colour Rule.** A state, priority or label is never colour alone: states and priorities carry their shape, labels carry their name beside the swatch.

**The Chip Contrast Rule.** A label colour never carries text and never sits behind text. It appears only as an 8px square swatch before ink text on the field ground, so text contrast is ink on field whatever the key, and every swatch holds at least 3:1 against sheet, legend and field in both editions (measured at least 3.6:1 light, 5.3:1 night).

**The Water-Is-Rare Rule.** One water-blue fill per screen: the primary action. Everything else water touches is a ring, a tint, a 2px line or a link.

## Typography

**Body Font:** Source Sans 3 Variable (fallback: system-ui, -apple-system, Segoe UI, Roboto, sans-serif), bundled from `@fontsource-variable/source-sans-3`; no font CDN.
**Code Font:** the system monospace stack, for code inside markdown only.

**Character:** a single humanist sans doing every job, sized on a fixed rem scale (about 1.15 between steps), with weight and letter-spaced capitals doing the hierarchy that other systems give to a second face.

### Hierarchy
- **Headline** (700, 24px/30px): the issue title, sign-in and workspace headings.
- **Title** (700, 19px/24px): page titles in the 56px header; dialog headings; markdown h1.
- **Body Long** (400, 16px, line-height 1.6): issue descriptions and comments in the 768px column; inputs on phones (16px prevents zoom).
- **Name** (600 or 700, 15px): the workspace name in the switcher and the mobile top bar, the wordmark on the workspaces page; at 400 in ink-2 tabular numerals, the page-header count.
- **Body** (400, 14px/20px): rows, nav, controls, menus, toasts.
- **Label** (400, 12px/16px): dates, meta, sync status, chip-scale text.
- **Key** (600, 12px, +0.03em, tabular numerals): issue and project keys (`key-ref`). 14px in the issue breadcrumb.
- **Caps** (700, 10.5px/16px, +0.14em, uppercase, ink-2): section labels like a map's marginalia: the Projects heading, the column header row, the legend strip label, menu labels, markdown h3 and h4. Never a dialog title, and never a label set above a heading.

Page-header key chip: 11px, 700, +0.08em, hairline box.

### Markdown (`markdown` utility, inside the 768px text column)
16px/1.6 ink; blocks spaced 0.75em; h1 19px and h2 17px, 700, line-height 1.25, 1.5em above, balanced; h3 and h4 as caps in ink-2. Links in water-text, underlined 1px with a 2px offset. Lists indented 1.375em with ink-2 markers, items 0.25em apart. Inline code in mono at 0.85em on the muted tint with a 2px radius; pre blocks in 13px/1.55 mono on field with a hairline, 3px radius, 12px by 14px padding, scrolling sideways. Blockquotes indented 1em, italic, ink-2, no side bar. Tables collapse with hairline row rules and tabular numerals; hr is a hairline; images max 100% wide with a 3px radius. A mention (`@[Name](userId)`) shows as `@Name` in 600 ink, never as a link. A task-list item puts its disabled box (ink accent) where the marker was. Only absolute http, https and mailto targets stay links (web links open in a new tab), plus fragments of the same document (footnotes); raw HTML shows as the text it is. An image shows inline only from this deployment's attachment route (`/api/w/:id/files/:id`); another host's image is a link reading "Image: <alt>", so no image request tells a third party who read the issue, or when.

### Named Rules
**The One Face Rule.** Source Sans 3 is the only face. Monospace is for code in markdown, never for keys, numbers or chrome.

**The Grid Reference Rule.** Keys are set in the sans at 600 with tabular numerals and slight tracking, in fixed-width columns (64px in list rows, 36px in the sidebar), so they align down the sheet like grid references.

## Layout

A fixed app shell on a 16px gutter. Left, the 240px legend panel; below 768px it becomes a 256px drawer behind a 48px top bar on the legend ground. The work area opens with the double neat-line, then the 56px page header (title, key chip, count, controls, one primary button), then on the issue list the 40px legend strip (each state's symbol, name and count; below 640px symbol and count only, still named `<State>, <count>` for assistive tech), then a 28px caps column header (from 768px), then sticky 34px group bands and 40px rows.

The page header's tools (the filter box, Filter, Display and the list/board switch) sit beside the title from 1024px; below it they take a 44px row of their own under the title, icons only.

List rows use one grid shared with the column header and the group bands: 14px checkbox, 16px priority, 64px key (from 640px), 16px status symbol, flexible title (with up to two label chips at its end, from 1024px), 56px created and updated dates (from 768px), 24px avatar, 12px column gap. The Display menu's properties drop their columns. The grid names its status and title lines, so a group band puts its collapse button over the checkbox, priority and key columns, its symbol over the status column, and its name over the titles.

The board: one 320px column per workflow state, in workflow order, 16px apart inside a 16px inset; the board scrolls sideways and each column scrolls on its own.

The issue page centres a 768px text column (plus 16px gutters inside it) in the space left of the 288px properties panel; below 1024px the properties stack and the page keeps the 16px gutter.

The command palette is 640px wide (less the 16px gutters on a phone), horizontally centred, 12% of the viewport from the top (16px below 640px), and at most 76% of the viewport tall; its list scrolls inside it.

Breakpoints: 640px (key column appears; legend strip shows names), 768px (sidebar replaces drawer; dates and column header appear; toasts move bottom-right), 1024px (properties panel beside the text column; label chips in rows; the page header's tools beside the title).

### Named Rules
**The Density Rule.** List rows are 40px, nav rows 32px, group bands 34px. On coarse pointers and in the drawer, every row, group band, menu item, button, icon button and input grows to 44px; density never wins over touch.

## Elevation & Depth

Flat by default. Depth on the sheet comes from tonal grounds (sheet, legend, field, the opaque group band) and hairline rules. Only floating overlays cast a shadow: menus, popovers, dialogs, the drawer, toasts and a drag overlay. Behind dialogs and the drawer sits a plain scrim with no blur.

### Shadow Vocabulary
- **Overlay** (`box-shadow: 0 10px 28px -8px rgb(30 30 28 / 0.22), 0 2px 6px -2px rgb(30 30 28 / 0.1)`; night: `0 12px 32px -8px rgb(0 0 0 / 0.6), 0 2px 6px -2px rgb(0 0 0 / 0.4)`): every floating overlay, always with a hairline ring.

### Named Rules
**The Overlays-Only Rule.** If it sits on the sheet, it has no shadow. Cards, outline buttons and inputs are separated by rules, not lift.

**The No-Glass Rule.** No backdrop blur, no translucency on surfaces; scrims are flat tints.

## Shapes

Small, square-shouldered boxes: 3px on every box (buttons, inputs, chips, cards, menus, dialogs, toasts, pre blocks), 2px on the smallest marks (inline code, the urgent priority square), 1px on project swatches. Avatars are the only circles; "unassigned" is an empty 1.5px dashed ink-3 circle. Borders are 1px hairlines in rule. Icons are line symbols in one 1.5px stroke with non-scaling strokes, so the weight is the same at every size (lucide and Filigree's own `data-symbol` SVGs). The double neat-line is a 4px band bounded by two 1px lines at ink 50%.

## Components

### Buttons
Semibold, compact, no lift.
- **Shape:** 3px radius; 36px tall (32px small), 44px on coarse pointers; 44px `icon-touch` for the top-bar menu.
- **Primary:** water fill, white text (sheet-coloured in the night edition). Hover steps 14% toward ink. One per screen.
- **Outline:** field ground (legend in the night edition), hairline border, hover steps 5% toward ink; no shadow.
- **Ghost:** transparent; hover takes the muted tint.
- **Link:** water-text, underline on hover with a 2px offset.
- **Focus:** a 2px water outline at 2px offset. Pressed: 1px down.

### Inputs / Fields
- **Style:** field ground, 1px ink-3 boundary (at least 3:1, WCAG 1.4.11), 3px radius, 36px tall, 44px on coarse pointers, 16px text on phones and 14px from 768px.
- **Focus:** water border plus a 1px water ring.
- **Error:** urgent border with a faint urgent ring.

### Chips
- **Label chip** (`label-chip`): 20px tall, field ground, hairline, 3px radius, 11.5px 600 ink text, an 8px square swatch in the label colour, 5px gap. At most two per row, then `+n` in the same chip.
- **Key chip** (page header): 11px 700 +0.08em ink-2 in a hairline box.

### Navigation (the legend panel)
Legend ground. A 44px workspace switcher with a 22px ink mark; 32px rows with 16px ink-2 line icons; a caps "Projects" heading; project rows as legend entries: 10px swatch, 36px key column, name. The active row takes the sidebar tint and semibold text, and its key turns ink. Kbd hints in ink-2 tabular numerals. On hover, the key and the kbd hint turn ink (ink-2 on the hover tint would fall under 4.5:1). A footer at least 52px tall (it grows only for the unsaved notice) with the avatar and the sync status (a 7px dot: wood Live, ochre waiting, ink-3 pulsing while syncing; "Offline" in semibold ink). While a local write has failed and is not made good, a second line sits under the network status, which stays: lucide's octagon-x at 12px in urgent (the error toast's symbol), centred under the dot, then "Changes could not be saved on this device" in semibold ink, starting where the status label starts and wrapping, never truncated. At the footer's end, a 32px ink-2 keyboard button (44px on touch) that opens the shortcut list. The first nav row is Search (Ctrl K), which opens the command palette.

### List rows and interaction states
- **Row:** 40px (44px on touch), hairline below, whole row is a link.
- **Hover:** the hover tint.
- **Keyboard focus (J/K, or Tab onto the row's link):** the selected tint plus a full 2px water outline inset on the row. A selected row keeps its tint and gains the outline, so focus always shows. Never a one-sided bar.
- **Two rows, one issue:** grouped by label, an issue with two labels has a row in each group. Focus and selection belong to the issue, so both rows show them; J and K step through each issue once and reveal its first row.
- **X selection:** the selected tint plus a checked box at the row's start; the box appears on hover or focus (always on coarse pointers, and on every row while anything is selected). A selected row keeps its tint under the pointer.
- **Sticky group header:** the opaque group band with a hairline below, on the rows' grid: collapse button, the group's symbol (a state's or priority's shape, an assignee's avatar, a label's swatch), name and count, and a "+" at the end for a state group.
- **In-place pickers:** the priority and status symbols, the label chips and the avatar are buttons over the row's link (a hover tint with a 2px radius, a hit area 4px past the symbol, 12px on coarse pointers). A row without labels shows a 14px ink-2 tag icon in their place on hover or focus.
- **Pending key** (`WEB-?`) and **unconfirmed field:** the `unconfirmed` utility, a 1px dotted underline in ink-3 with a 3px offset, removed on acknowledgement. No spinner.
- **Agent badge** (`agent-badge`): after an actor's name; an 18px outlined tag, 10.5px 700 capitals at +0.08em in ink-2, hairline, 3px radius. It reads "Agent" and follows the name as `formatActor` writes it: "Ana Ruiz (via Claude Code)".

### Checkbox
- **Style** (`checkbox`): 14px square, 2px radius (a mark), 1px control boundary (ink-3, at least 3:1) on the field ground; hover takes an ink-2 boundary.
- **Checked** (`checkbox-checked`): an ink fill and ink boundary with a sheet-coloured check (lucide's check at 12px, the 1.5px stroke). Not water: the Water-Is-Rare Rule keeps the one water fill for the primary action, and the selected row's water tint already says "selected".
- **Focus:** a 2px water outline at 2px offset. The hit area reaches 5px past the box (24px), 15px on coarse pointers (44px).

### Switch
- **Style** (`switch`): an on/off setting that applies at once (Settings → Profile, Single-key shortcuts). A 32 by 18px track with the 3px box radius (avatars stay the only circles), the 1px control boundary (ink-3) on the field ground, and a 12px square thumb (2px radius) in ink-2 at a 2px inset; hover takes an ink-2 boundary.
- **On** (`switch-checked`): the track fills with ink (ink boundary) and the thumb turns sheet-coloured and moves 14px right over 160ms (instant under reduced motion). Not water, as the checkbox.
- **Label and focus:** its name and an ink-2 sentence sit to its left, linked as its label and description; a 2px water outline at 2px offset; the hit area reaches 44px on coarse pointers.

### Board
- **Column** (`board-column`): 320px on the opaque group band, 3px radius, no rule; a 34px header (44px on touch) with the state symbol, the name in 700, the count in ink-2 tabular numerals and "+" at the end; cards 8px apart inside an 8px inset. A column under a drag takes a hairline ring.
- **Card** (`board-card`): field ground, hairline, 3px radius, no shadow (it sits on the sheet), 10px by 12px padding, 6px between its lines: status symbol, key in `key-ref` ink-2 and the 20px avatar at the end; the title in at most two lines; priority and label chips. Hover takes an ink-3 edge; keyboard focus a 2px water outline inside its edge; a selected card a 10% water mix on the field.

### Drag (board)
The source drops to 0.4 opacity; the overlay is the card on the field ground with an ink-3 edge and the overlay shadow, not rotated, with no drop animation; the drop indicator is a 2px water line between the cards (`--drag-source`, `--drop`, `--overlay-shadow`). The whole column takes a drop, its empty space included (at its end). Within a column, cards move only in manual order (offered on the board only); outside it, a drag over its own column shows one ink-2 line under the header, "Order by Manual (Display) to place cards by hand", instead of a drop line. Across columns, a drop changes the state.

**Moving without dragging** (manual order): each card has a Move menu behind a 20px ellipsis button before the avatar (shown on hover or focus, always on coarse pointers): Move to top, Move up, Move down, Move to bottom, with their keys (Alt Home, Alt ↑, Alt ↓, Alt End) as menu shortcuts; moves that change nothing are disabled. The same keys work while the card's link has focus (or the card has the J/K focus), which stays on the card, and do nothing while any menu is open, its own Move menu included; a polite live region says what moved.

### Bulk bar
With a selection, a toolbar floats 16px above the bottom of the list, centred (`bulk-bar`, a floating overlay: popover ground, hairline, overlay shadow): the count in 600 tabular numerals, a hairline divider, Status, Priority, Assignee and Labels as 32px outline pickers (44px on touch), and Clear. It wraps on a phone. It never offers delete. While it shows, the list and the board's columns keep its height plus 24px free at their end and as scroll padding, so a row or card J, K or Tab brings into view always stops above it (WCAG 2.4.11).

### Pickers, Display and Filter menus
- **Status, priority, assignee:** menus of radio items, each with its legend symbol or avatar, under a caps label.
- **Labels:** a popover: a search field ruled off at the top ("Find or create a label…"), then the labels with their swatches, a check on those every chosen issue has (a count on those some have), and **Create label "…"** with a plus when no label has the typed name. Arrow keys move the active row (the accent tint); Enter takes it.
- **Display:** Layout, Group by, Order by (radio items) and Properties (check items) under caps labels; Reset to default when changed. The Display button carries a 7px ink dot ringed in the sheet when the page is not at its default.
- **Filter:** submenus of check items per field (Status, Assignee, Priority, Label), each with its symbol; the button shows the number of active values.
- **Layout switch:** list and board icons in one hairline box; the current one takes the selected tint and ink.
- **Legend strip:** a state in the filter is pressed: the selected tint and semibold text.

### Issue page
- **Column:** the 768px text column (plus 16px gutters) centred left of the panel; 32px above the title, 24px between the text block, the stacked properties and the activity, 64px below the comment box.
- **Title and description:** the title in Headline, a button that becomes a field (Enter saves, Esc cancels). The description is the `markdown` body, on the hover tint when pointed at; a click on it (not on a link, not the end of a selection) or its 24px pencil button (on hover or focus, always on coarse pointers) opens a 16px field, with "Markdown. Ctrl+Enter saves, Esc cancels." in ink-2 under it, then Cancel (ghost) and Save (primary). Empty, it is one ink-2 line, "Add a description…". For a viewer the title is the heading alone and the description the text alone: no button, field, pencil or hover tint (and nothing for an empty description).
- **Properties panel:** 288px with a hairline on its left and a 20px inset, from 1024px (from 45rem of pane in the Inbox). Narrower, it sits between the text and the activity, ruled above and below, as a two-column grid from 640px. Rows: a 96px ink-2 label column and 32px values (44px on touch) that open their pickers. Project is shown (swatch, key in `key-ref` ink-2, name), not changed. A value the server has not confirmed carries `unconfirmed`, and so does the name of a label chip a pending change adds.
- **Attachments** (only with file storage on): rows on the field ground, hairline, 3px radius, 8px apart. A file row is 40px: a 16px ink-2 file symbol, the name (a download link), the size in 12px ink-2 tabular numerals, the uploader in ink-2 (from 640px) and a 24px remove ✕ at the end. An image shows above its row on the group band, at most 320px tall and contained; a video plays in a `<video>` in the same place. An upload in flight is its own 40px row (paperclip, name, the indeterminate upload bar: a 64px hairline track with a water third sweeping it, at rest under reduced motion), never a spinner. Attach is a 32px ghost button in ink-2 with the paperclip. Files dragged over the issue show a 2px dashed water ring on the selected tint, fixed over the visible part of the issue (inset 8px, wherever it is scrolled), with "Drop to attach" in 600 ink. A paste of files attaches them, except into a field when the clipboard also holds text (an office app copies both): that stays a paste of text. A viewer sees the files with no Attach, remove, drop or paste.
- **Activity:** a caps "Activity" heading, then lines and comments, oldest first. A line is 14px ink-2 on a 20px icon column (the state's or priority's legend symbol, the new assignee's 16px avatar, or a 16px ink-2 line icon: plus for created, type for the title, lines for the description, tag for labels, user-minus for unassigned): the actor in 600 ink (with the agent badge), the change with the changed value in 600 ink, then a middle dot and the relative time (the full date in its title). Labels show as label chips; a deleted label as "a removed label". The description line has no diff.
- **Comment card:** field ground, hairline, 3px radius, no shadow, 8px above and below; a 40px head (20px avatar, the author in 600 ink with the agent badge, then a middle dot, the time and "edited" in ink-2, and a 24px ellipsis menu: Edit for the author, Copy link), then the `markdown` body with a 12px inset. Editing swaps the body for the comment box with Cancel and Save. A comment the server has not confirmed carries `unconfirmed` on its time.
- **Comment box:** a 16px field (14px from 768px), "Leave a comment…", growing with its text; under it "Markdown. Type @ to mention someone." in ink-2, the Ctrl + Enter hint (from 640px) and the primary Comment button. Viewers get one ink-2 sentence instead.
- **Mention picker:** `@` in the comment box opens a 256px listbox above the field (a floating overlay: popover ground, hairline ring, overlay shadow): up to eight members who can see the issue, 32px rows (44px on touch) with a 20px avatar and the name, the active one on the accent tint. Arrow keys move, Enter or Tab inserts `@Name`, Esc closes; focus stays in the field. The field shows `@Name`; the body sent carries the token (never inside code). A second member with a name the field already shows for someone else goes in as the token itself. The field is a combobox, so the picker's open state is announced.
- **Header bar:** the breadcrumb, then a 32px ellipsis menu at the end: Copy link, and Copy key (off while the key is `WEB-?`). §5's Subscribe, archive and delete wait for their tasks.

### Overlays
- **Dialog:** popover ground, hairline ring, overlay shadow, 3px radius, scrim behind with no blur. Its heading is in sentence case in the Title style (700, 19px/24px, ink) ("New issue", "New project", "Remove member"), with any helper sentence under it in ink-2; never small caps.
- **Menus and popovers:** popover ground, hairline ring; status icons keep their legend colour when focused; items 44px on coarse pointers; caps menu labels.
- **Toasts:** popover ground, hairline, 3px radius, overlay shadow, 14px. Icons carry the meaning: error urgent, warning ochre, success wood, info ink-2; text stays ink. The rejected-change toast is the error toast. Bottom-right from 768px, bottom-centre on phones. Copy and duration are open for the task that ships rejection. Loading toasts are not used for pending changes (those show the `unconfirmed` underline); the toaster's `loading` icon override exists only so Sonner never falls back to its own spinner.
- **Command palette** (`palette`, Ctrl K or ⌘ K, the sidebar's Search row): a floating overlay (popover ground, hairline ring, overlay shadow, 3px radius) over the plain scrim, 640px wide. It opens with no entrance animation, within one frame, scrim included, and closes the same way; reduced motion changes nothing because nothing moves.
  - **Input** (`palette-input`): 48px tall (56px on coarse pointers), 16px ink text with an ink-2 placeholder at every width, a 16px ink-2 search symbol before it, and a hairline under it. No box of its own: the palette is the field. On a field's page the symbol becomes a 28px back button (44px on touch) and the issue's key chip (the page-header key chip) sits before the field, whose placeholder names the change ("Change status…").
  - **Groups** (`palette-group`): Issues, Navigation and Actions, in that order (layout §6), each under a caps heading on a 28px line (the column-header height), 4px apart. Actions starts with the focused issue's changes (Change status…, Change priority…, Assign to…, Change labels…), each followed by the issue's key in `key-ref` ink-2, then New issue and Keyboard shortcuts. The first row is the active one, so Enter after typing an issue's key or title opens it. A group with no match is left out; with no match at all, one ink-2 sentence in a 40px row.
  - **Rows** (`palette-row`): 40px (the list row; 44px on coarse pointers), 12px inset and gap, 14px ink, a 2px radius. Each leads with a 16px symbol: the state's legend symbol and the key in `key-ref` ink-2 in the 64px key column for an issue; the priority's shape, the assignee's 20px avatar, the label's 8px swatch, the project's 10px swatch and 36px key on the field pages and in Navigation; an ink-2 line icon for an action. A shortcut hint (ink-2, tabular) or the current value's check sits at the end. The active row (arrow keys, pointer) takes the accent tint, as the pickers' active rows do, never water; its hint and key turn ink.
  - **Footer:** a 32px hairline-ruled line of ink-2 hints (the keys in 600 ink) from 640px and on fine pointers only.
- **Shortcut list** (`?`, the palette's Keyboard shortcuts, the keyboard button in the sidebar footer): a dialog headed "Keyboard shortcuts" in the Title style with one ink-2 sentence under it; the keymap's areas as caps sections, two columns from 640px, each binding a 32px row (44px on touch) with a hairline between rows: what it does in 14px ink, then its keys as key caps. The sentence says single-key shortcuts can be turned off in Settings → Profile (a water-text link); while they are off it says so, and their rows' names turn ink-2.
- **Single-key shortcuts** (WCAG 2.1.4): one printable key with no Ctrl, ⌘ or Alt (C, /, ?, J, K, X, S, P, A, L, E) can be turned off per user on this device, with the switch in Settings → Profile (on by default). Off, those keys do nothing and their hints leave the sidebar, the palette and the Inbox header; Mod+K, Enter, Esc and the Alt moves keep working. Mod is ⌘ on Apple platforms and Ctrl elsewhere.
- **Key cap** (`key-cap`): one key: 20px tall, at least 20px wide, field ground, hairline, 3px radius, 12px 600 ink-2 tabular (the Key style); a chord is caps 4px apart (Ctrl K, Alt ↑). Inline hints in menus, the sidebar and the palette stay plain ink-2 text.

### Motion
State changes only: 160ms by default, ease-out `cubic-bezier(0.22, 1, 0.36, 1)`. Dialogs fade over 150ms with a 0.98 zoom; the drawer slides over 200ms; the legend-strip jump scrolls instantly. No load choreography. Under `prefers-reduced-motion: reduce` every transition and animation is instant and the sync dot stops pulsing.

## Do's and Don'ts

### Do:
- **Do** give every state and priority its legend shape and its legend colour together, from `StatusIcon` and `PriorityIcon`.
- **Do** set keys with `key-ref` in fixed-width columns (64px in rows, 36px in the sidebar).
- **Do** use water-text, not water, whenever water is small text.
- **Do** keep ink-3 for symbols and boundaries; secondary text is ink-2.
- **Do** grow every row, menu item, button and input to 44px on coarse pointers and in the drawer.
- **Do** mark unconfirmed values with the dotted `unconfirmed` underline and nothing else.
- **Do** keep the refusal page in `oauth.ts` in step with `index.css` when a value changes.

### Don't:
- **Don't** use violet, gradients, glass or backdrop blur anywhere.
- **Don't** put a shadow on anything that sits on the sheet; shadows are for floating overlays.
- **Don't** put text on a label colour or a label colour behind text.
- **Don't** mark focus or selection with a one-sided coloured bar; use the tint and the full outline or the checkbox.
- **Don't** show a spinner for a pending change or a navigation.
- **Don't** use monospace for keys, numbers or chrome.
- **Don't** fetch fonts from a CDN; the face is bundled.
- **Don't** animate on load or give an entrance to the command palette.
