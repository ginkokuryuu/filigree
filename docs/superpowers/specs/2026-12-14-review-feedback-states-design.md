# Review and Feedback workflow states

Short design. Approved by the user on 2026-12-14.

## Intent
The team's flow has two steps after In Progress: a change goes to **Review**, and if the reviewer has comments it goes to **Feedback** before **Done**. Today the default workflow is Backlog, Todo, In Progress, Done, Canceled, and there is no screen to edit a project's states.

## Goals
- **Default workflow** for every new project: Backlog → Todo → In Progress → Review → Feedback → Done → Canceled.
- **Existing projects** (the team's staging data included) get Review and Feedback once, between In Progress and Done:
  - open tabs receive them live, with no reload;
  - existing issues keep their state.
- **Both new states are the `started` kind,** so they count as open work like In Progress.
- **The three in-progress states are told apart at a glance:**
  - In Progress is a circle filled to a quarter;
  - Review is filled to half;
  - Feedback is filled to three quarters and drawn in the contour orange, because Feedback asks someone to act.

  The name always shows beside the symbol.

## Correction to the approved design
- **What was proposed:** Feedback in ochre.
- **Why it can't work:** every in-progress state is already drawn in ochre (`--status-started`), so ochre would not set Feedback apart.
- **Controller call:** Feedback uses `--contour`, which exists in light (#b5652a) and night (#d08a4e). Told to the user in the plan handoff.

## Non-goals
- A screen for editing a project's states.
- Per-state colours stored in the data.
- Changes to the seed generator's demo workflow (`tools/seed`).
- A protocol, client-store or D1 change.

## Anti-goals
- A project with Review or Feedback twice.
- Lost or moved issues.
- An object migration that writes per issue, or runs past the Free plan's 10 ms on a large workspace.

## Constraints
- **Free plan iron-clad.** The migration writes only per project: 2 states and their 2 `sync_log` rows each. Its CPU is bounded by the project count, never the issue count.
- **States live in the workspace object's `workflow_states`,** created by `createProject` (apps/worker/src/workspace/apply.ts). Object schema migrations run in the object's constructor (`WORKSPACE_MIGRATIONS`, schema.ts). The next free version is 7.
- **Clients learn of the new rows** the way they learn of any change: `sync_log` rows, sent to connected clients on catch-up and covered by snapshots.
- **Look:** DESIGN.md. Colour is never the only signal.
- **Performance:** the issue list (10,000 issues) and the board must keep their perf gates. Working out a state's fill must cost nothing per row.

## Approaches considered
1. **Defaults plus a one-time object migration that inserts and logs the two states (chosen).** It uses the existing migration path and sync.
2. **Add the states lazily, on a project's next write.** Projects nobody edits would never get them, and the add would land inside an unrelated transaction.
3. **Build per-project state editing now.** That is the right long-term tool, but far more than asked, and the user wants this flow by default.

## Left to the builder
- **Placement** of the new states between In Progress and Done in existing projects: fractional positions between the last `started` state and the first `completed` one.
- **The migration's actor and txId** for its `sync_log` rows.
- **How the client works out each state's fill** (a cached store lookup).
