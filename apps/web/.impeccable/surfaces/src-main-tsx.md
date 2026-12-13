---
version: 1
slug: "src-main-tsx"
primary_target: "src/main.tsx"
related_targets: ["src"]
---

# Surface: Filigree app (all signed-in screens)

## Scope and mode
The whole web app shell and its screens: sign-in, workspaces, issue list, board, issue page, overlays, settings. Mode: **Operate**. Structure is fixed by `docs/superpowers/specs/2026-12-08-filigree-ui-layout.md` §1–§7; this brief sets only the look.

## Audience, job, constraints
Small self-hosting teams who keep Filigree open all day: list, board and issue page in an even mix; phones for checking and quick edits. Click to new page within one frame, no spinners on navigation. WCAG 2.2 AA. What would feel wrong: decoration that makes it feel slower than it is (gradients, glass, shadows, gratuitous motion). No violet. Fonts self-hosted.

## Direction contract
THESIS: The workspace reads like a survey sheet: one fixed legend gives every state, priority, label and project one colour and one symbol, and a key finds any issue the way a grid reference finds a place. It refuses the category default of grey chrome with one violet or blue accent, and decoration standing in for speed.

OWN-WORLD: Light is the sheet: ground #FAFAF6, legend panel (sidebar) #EFEFE8, ink #1E1E1C, hairline rules at ink 12%, a double neat-line (two hairlines 2px apart) along the top of the work area. Water blue #2B7BB9 means selection, focus, links and the primary action; woodland green #4E8F3A means done and Live; contour brown #B5652A means high; red-brown #B0361F means urgent. Dark is the night edition: ground #15181B, legend panel #1C2024, sheet-white text #ECECE6, inks lightened (blue ~#5AA3DB, green ~#6FB35A, brown ~#D08A4E, urgent ~#E0614A). One face, Source Sans 3, self-hosted; keys set as references in tabular numerals; section labels in letter-spaced small caps like map marginalia. Line-symbol icons, one 1.5px stroke. Radius 3px. Shadows only on floating overlays.

STORY: A teammate opens Filigree and knows where they are from the legend panel, reads state, priority and project at a glance by symbol and colour, moves with J and K, changes fields in place, and never waits on the network.

FIRST VIEWPORT: The issue list. Left, the 240px legend panel: workspace switcher, primary nav, Projects as legend entries (swatch, key, name), Views, footer with avatar and sync status. Top, the 56px header: title, key chip, count, filter input, Filter, Display, list/board toggle, and the one primary button, "New issue", in water blue. Under it the legend strip: each state's symbol, name and count, which also jumps to and filters its group. Then the column header row and grouped 40px rows. Signature move: the legend, defined once and shown in the header strip, the filter menu and the empty states. Motion grammar: 150–200 ms ease-out for state changes only; no load choreography; reduced motion swaps instantly.

FORM: Survey Sheet, position 1 on my ordered list (my pick; the user chose it over the dealt position 5), seed:b15ae584866cfee8.

FINISH: unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance

## Composition reference
Approved sketches: `.impeccable/mocks/decision/model-pick.html` (light) and `model-pick-dark.html` (dark). They are code-led sketches of the first viewport, the composition the build matches.

## Unresolved
- Label colour keys (8–10) and their light/dark values: set in this build, mirrored by `LABEL_COLORS` in Task 2.1.
