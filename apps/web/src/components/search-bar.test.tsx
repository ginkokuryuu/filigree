import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import type { Label, Member, Project, WorkflowState } from "@filigree/domain";
import { act, StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it } from "vitest";
import type { WorkspaceStore } from "@/store/workspace-store";
import { completions, QueryBar, QueryBarProvider, queryLanguage, useQueryBar } from "./search-bar";

const member = (userId: string, name: string): Member => ({ userId, name, role: "member", image: null, joinedAt: 0 });
const state = (id: string, name: string, position: number): WorkflowState => ({ id, projectId: "p1", name, category: "unstarted", position });
const store = {
  members: new Map([
    ["u1", member("u1", "Ana Lima")],
    ["u2", member("u2", "Bo")],
  ]),
  workflowStates: new Map([
    ["s1", state("s1", "Todo", 1)],
    ["s2", state("s2", "In Progress", 2)],
    ["s3", { ...state("s3", "todo", 1), projectId: "p2" }],
  ]),
  labels: new Map<string, Label>([
    ["l1", { id: "l1", name: "Bug", color: "red", archivedAt: null }],
    ["l2", { id: "l2", name: "Old", color: "red", archivedAt: 5 }],
  ]),
  projects: new Map<string, Project>([["p1", { id: "p1", key: "WEB", name: "Web", visibility: "workspace", createdAt: 0, archivedAt: null, color: null }]]),
} as unknown as WorkspaceStore;

/** The suggestions with the cursor at the end of `doc` (or at `|`). */
function suggest(doc: string, explicit = false): CompletionResult | null {
  const pos = doc.includes("|") ? doc.indexOf("|") : doc.length;
  const text = doc.replace("|", "");
  const s = EditorState.create({ doc: text, extensions: [queryLanguage] });
  return completions(() => store)(new CompletionContext(s, pos, explicit)) as CompletionResult | null;
}
const labels = (r: CompletionResult | null) => r?.options.map((o) => o.label) ?? [];

describe("query bar suggestions", () => {
  it("assignee: suggests members, written as their quoted full name, and me and empty", () => {
    const r = suggest("login assignee: ");
    expect(labels(r)).toEqual(["me", "empty", '"Ana Lima"', "Bo"]);
    expect(r?.options.find((o) => o.label === '"Ana Lima"')?.displayLabel).toBe("Ana Lima");
    // Mid-value: the typed part is replaced, and a quoted part counts as the value being typed.
    expect(suggest("assignee: an")?.from).toBe("assignee: ".length);
    // Right after the colon, with nothing typed yet, and glued to it.
    expect(suggest("assignee:")?.from).toBe("assignee:".length);
    expect(suggest("assignee:an")?.from).toBe("assignee:".length);
    expect(suggest('assignee: "Ana L')?.from).toBe("assignee: ".length);
    // After a comma in the list, too, and in any case.
    expect(labels(suggest("ASSIGNEE: me, "))).toContain('"Ana Lima"');
    expect(labels(suggest("reporter:"))).toEqual(["me", '"Ana Lima"', "Bo"]);
  });

  it("state:, label:, project: and priority: suggest their values from the store", () => {
    // One per name, whatever the project or case.
    expect(labels(suggest("state: "))).toEqual(["Todo", '"In Progress"']);
    expect(labels(suggest("label:"))).toEqual(["empty", "Bug"]);
    expect(labels(suggest("project: "))).toEqual(["WEB"]);
    expect(labels(suggest("priority: "))).toEqual(["urgent", "high", "medium", "low", "none"]);
    expect(labels(suggest("updated: "))).toContain(">now-7d");
  });

  it("suggests field names at a term's start, never inside a word or after the field's value", () => {
    expect(labels(suggest("login ass"))).toContain("assignee:");
    expect(suggest("login ass")?.from).toBe("login ".length);
    expect(labels(suggest("-lab"))).toContain("label:");
    // One letter is not enough to pop the list up (an explicit request is).
    expect(suggest("login a")).toBeNull();
    expect(labels(suggest("login a", true))).toContain("assignee:");
    expect(suggest("foo-ba")).toBeNull();
    expect(suggest("login ")).toBeNull();
    expect(labels(suggest("login ", true))).toHaveLength(8);
    // `state: Todo bu`: bu is a new term, not a value.
    expect(labels(suggest("state: Todo bu"))).toContain("assignee:");
    expect(labels(suggest("state: Todo bu"))).not.toContain("Todo");
  });
});

describe("the shared editor", () => {
  it("survives StrictMode's extra cleanup and setup on mount: typing still reaches the page (fix round 1, I3)", () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const seen: string[] = [];
    let controller: ReturnType<typeof useQueryBar> | null = null;
    function Page() {
      const [value, setValue] = useState("state: Todo");
      controller = useQueryBar();
      return (
        <QueryBar
          value={value}
          onChange={(q) => {
            seen.push(q);
            setValue(q);
          }}
          invalid={false}
        />
      );
    }
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    act(() =>
      root.render(
        <StrictMode>
          <QueryBarProvider store={store}>
            <Page />
          </QueryBarProvider>
        </StrictMode>,
      ),
    );
    const view = controller!.view;
    // One editor in the page, live, holding the page's text.
    expect(host.querySelectorAll(".cm-editor")).toHaveLength(1);
    expect(host.contains(view.dom)).toBe(true);
    expect(view.state.doc.toString()).toBe("state: Todo");
    act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: " bug" } }));
    expect(seen).toEqual(["state: Todo bug"]);
    expect(host.querySelector(".cm-content")?.textContent).toBe("state: Todo bug");
    act(() => root.unmount());
    host.remove();
  });
});
