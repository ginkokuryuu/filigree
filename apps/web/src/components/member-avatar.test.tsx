import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MemberAvatar } from "./member-avatar";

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

describe("MemberAvatar", () => {
  it("shows the initial under the picture, and the picture's URL once", () => {
    const host = mount(<MemberAvatar name="Ada" image="https://pics.example/ada.png" />);
    expect(host.textContent).toBe("A");
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://pics.example/ada.png");
  });

  it("never asks for a picture that failed again in this tab: the next avatar shows the initial at once", () => {
    const url = "https://pics.example/broken.png";
    const first = mount(<MemberAvatar name="Bo" image={url} />);
    act(() => first.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(first.querySelector("img")).toBeNull();
    expect(first.textContent).toBe("B");
    // A new row or page showing the same person: no <img>, so no request.
    const second = mount(<MemberAvatar name="Bo" image={url} />);
    expect(second.querySelector("img")).toBeNull();
    expect(second.textContent).toBe("B");
  });

  it("tries a failed picture again once the browser is back online", () => {
    const url = "https://pics.example/blip.png";
    const first = mount(<MemberAvatar name="Di" image={url} />);
    act(() => first.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(mount(<MemberAvatar name="Di" image={url} />).querySelector("img")).toBeNull();
    window.dispatchEvent(new Event("online"));
    expect(mount(<MemberAvatar name="Di" image={url} />).querySelector("img")?.getAttribute("src")).toBe(url);
  });

  it("falls back to the fallback picture when the first one failed", () => {
    const broken = "https://pics.example/gone.png";
    const host = mount(<MemberAvatar name="Cy" image={broken} fallbackImage="https://pics.example/provider.png" />);
    act(() => host.querySelector("img")!.dispatchEvent(new Event("error")));
    expect(host.querySelector("img")?.getAttribute("src")).toBe("https://pics.example/provider.png");
  });
});
