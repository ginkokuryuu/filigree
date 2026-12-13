import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Checkbox } from "./checkbox";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

const mounted: { root: Root; host: HTMLElement }[] = [];
function mount(node: React.ReactNode): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(node));
  mounted.push({ root, host });
  return host;
}
afterEach(() => {
  for (const { root, host } of mounted.splice(0)) {
    act(() => root.unmount());
    host.remove();
  }
});

describe("Checkbox (plain)", () => {
  it("is a named checkbox with Radix's state attributes, and Enter does not toggle it", () => {
    let clicks = 0;
    const host = mount(<Checkbox aria-label="Select WEB-1" checked={false} onClick={() => clicks++} />);
    const box = host.querySelector("button")!;
    expect(box.getAttribute("role")).toBe("checkbox");
    expect(box.getAttribute("aria-checked")).toBe("false");
    expect(box.dataset.state).toBe("unchecked");
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
    act(() => box.dispatchEvent(enter));
    expect(enter.defaultPrevented).toBe(true);
    act(() => box.click());
    expect(clicks).toBe(1);
  });
});
