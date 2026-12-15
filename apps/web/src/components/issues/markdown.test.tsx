import type { Attachment, Member } from "@filigree/domain";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { FileContext, type FileResolver } from "./file-context";
import { Markdown, MARKDOWN_CACHE_SIZE, markdownTree } from "./markdown";

const ana: Member = { userId: "u-ana", role: "member", name: "Ana Ruiz", image: null, joinedAt: 1 };
const members = new Map([[ana.userId, ana]]);

/** The rendered markdown as a DOM tree. */
function render(source: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = renderToStaticMarkup(<Markdown source={source} members={members} />);
  return host;
}

/** Every attribute value of every element, lower-cased. */
const attributes = (root: HTMLElement) =>
  [...root.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => `${a.name}=${a.value}`.toLowerCase()));

describe("Markdown", () => {
  it("markdown renders <script>, <img onerror> and javascript: links inert", () => {
    const root = render(
      [
        "<script>alert(1)</script>",
        "",
        '<img src="x" onerror="alert(2)">',
        "",
        "[click](javascript:alert(3)) [shout](JAVASCRIPT:alert(4)) [tab](java\tscript:alert(5)) [data](data:text/html,<b>x</b>)",
        "",
        "<javascript:alert(6)> [vb](vbscript:msgbox(7)) ![pic](javascript:alert(8))",
        "",
        '<a href="javascript:alert(9)">raw link</a>',
      ].join("\n"),
    );
    expect(root.querySelector("script, img, iframe, object, embed")).toBeNull();
    for (const attr of attributes(root)) {
      expect(attr).not.toMatch(/^on/);
      expect(attr).not.toMatch(/(java|vb)\s*script:|data:/);
    }
    // No link survives with a target outside the allowlist; the raw HTML shows as the text it is.
    expect(root.querySelectorAll("a")).toHaveLength(0);
    expect(root.textContent).toContain("<script>alert(1)</script>");
    expect(root.textContent).toContain('<img src="x" onerror="alert(2)">');
    expect(root.textContent).toContain("click");
  });

  it("reference links, entity-encoded schemes and SVG data images are inert too", () => {
    const root = render(
      [
        "[ref][r] and ![svg](data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+) and [enc](&#106;avascript:alert(1))",
        "",
        "[r]: javascript:alert(2)",
      ].join("\n"),
    );
    expect(root.querySelector("a, img")).toBeNull();
    for (const attr of attributes(root)) expect(attr).not.toMatch(/javascript:|data:/);
    expect(root.textContent).toContain("ref");
    expect(root.textContent).toContain("enc");
  });

  it("shows an attachment image inline, and another host's image only as a link to it", () => {
    const root = render("![shot](/api/w/w1/files/a1) ![pixel](https://tracker.example/p.gif)");
    const images = [...root.querySelectorAll("img")];
    expect(images.map((i) => i.getAttribute("src"))).toEqual(["/api/w/w1/files/a1"]);
    // Not loaded until the reader follows it: no request reports who read the issue, or when.
    const link = root.querySelector("a")!;
    expect(link.getAttribute("href")).toBe("https://tracker.example/p.gif");
    expect(link.textContent).toBe("Image: pixel");
  });

  it("a linked image renders one anchor", () => {
    const root = render("[![logo](https://example.com/logo.png)](https://example.com/home)");
    const links = root.querySelectorAll("a");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("https://example.com/home");
    expect(links[0]!.textContent).toBe("Image: logo");
  });

  it("links footnotes within the document", () => {
    const root = render("Safari only.[^1]\n\n[^1]: Seen on 18.2.");
    const ref = root.querySelector("sup a")!;
    expect(ref.getAttribute("href")).toMatch(/^#user-content-fn-1$/);
    expect(ref.hasAttribute("target")).toBe(false);
    expect(root.querySelector("#user-content-fn-1")).not.toBeNull();
  });

  it("links http, https and mailto targets, opening the web ones in a new tab", () => {
    const root = render("[docs](https://example.com/a) [plain](http://example.com) [mail](mailto:ana@example.com) [rel](/w/x)");
    const links = [...root.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://example.com/a", "http://example.com", "mailto:ana@example.com"]);
    expect(links[0]!.getAttribute("target")).toBe("_blank");
    expect(links[0]!.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(links[2]!.hasAttribute("target")).toBe(false);
    // A relative target is not on the list: the text stays, unlinked.
    expect(root.textContent).toContain("rel");
  });

  it("renders a mention as @Name, never as a link", () => {
    const root = render("Thanks @[Ana R.](u-ana), and @[Bo](u-gone). Odd: @[x](javascript:alert(1))");
    const mentions = [...root.querySelectorAll("[data-mention]")];
    // The member's current name; the token's name for someone the store does not know.
    expect(mentions.map((m) => m.textContent)).toEqual(["@Ana Ruiz", "@Bo", "@x"]);
    expect(root.querySelectorAll("a")).toHaveLength(0);
    expect(attributes(root).some((a) => a.includes("javascript"))).toBe(false);
  });

  it("leaves a mention token in code as written", () => {
    const root = render("`@[Ana](u-ana)`\n\n```\n@[Ana](u-ana)\n```");
    expect(root.querySelector("[data-mention]")).toBeNull();
    expect([...root.querySelectorAll("code")].map((c) => c.textContent?.trim())).toEqual(["@[Ana](u-ana)", "@[Ana](u-ana)"]);
  });

  it("renders GitHub-flavoured tables and task lists", () => {
    const root = render("| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done");
    expect(root.querySelector("table")).not.toBeNull();
    expect(root.querySelector("input[type=checkbox]")?.hasAttribute("disabled")).toBe(true);
  });

  describe("the parsed-text cache", () => {
    it("parses a text once: the same text with the same names gives the same tree", () => {
      const source = "A **bold** claim, with @[Ana](u-ana) and a [link](https://example.com).";
      const first = markdownTree(source, JSON.stringify({ "u-ana": "Ana Ruiz" }));
      expect(markdownTree(source, JSON.stringify({ "u-ana": "Ana Ruiz" }))).toBe(first);
      // Another name for a mentioned member, or another text, is another tree.
      expect(markdownTree(source, JSON.stringify({ "u-ana": "Ana Ruiz-Diaz" }))).not.toBe(first);
      expect(markdownTree(`${source} `, JSON.stringify({ "u-ana": "Ana Ruiz" }))).not.toBe(first);
    });

    it("keeps the most recently used texts, up to its size", () => {
      const names = JSON.stringify({});
      const first = markdownTree("cache entry 0", names);
      const kept = markdownTree("cache entry 1", names);
      for (let i = 2; i <= MARKDOWN_CACHE_SIZE; i++) {
        markdownTree(`cache entry ${i}`, names);
        // Entry 1 is used again all along, so it stays the most recently used.
        expect(markdownTree("cache entry 1", names)).toBe(kept);
      }
      // One more than it holds: the least recently used (entry 0) went, entry 1 is still there.
      expect(markdownTree("cache entry 1", names)).toBe(kept);
      expect(markdownTree("cache entry 0", names)).not.toBe(first);
    });

    it("renders a cached tree the same, and a mentioned member's new name at once", () => {
      const source = "Over to @[Ana](u-ana): see *this*.";
      const before = render(source).innerHTML;
      expect(render(source).innerHTML).toBe(before);
      const renamed = new Map([[ana.userId, { ...ana, name: "Ana Ruiz-Diaz" }]]);
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(<Markdown source={source} members={renamed} />);
      expect(host.querySelector("[data-mention]")?.textContent).toBe("@Ana Ruiz-Diaz");
      expect(host.querySelector("em")?.textContent).toBe("this");
    });
  });

  describe("attachment references", () => {
    const file = (id: string, name: string, contentType: Attachment["contentType"]): Attachment => ({
      id,
      issueId: "i1",
      projectId: "p1",
      name,
      contentType,
      size: 2048,
      uploaderId: "u-ana",
      createdAt: 1,
      removedAt: null,
    });
    const files = new Map([
      ["a1", file("a1", "shot.png", "image/png")],
      ["a2", file("a2", "spec.pdf", "application/pdf")],
      ["a4", file("a4", "clip.mp4", "video/mp4")],
    ]);
    const resolver: FileResolver = {
      fileOf: (ws, id) => (ws === "ws1" ? files.get(id) : undefined),
      arriving: (ws, id) => ws === "ws1" && id === "a5",
      open: () => undefined,
    };
    const renderWith = (source: string): HTMLElement => {
      const host = document.createElement("div");
      host.innerHTML = renderToStaticMarkup(
        <FileContext.Provider value={resolver}>
          <Markdown source={source} members={members} />
        </FileContext.Provider>,
      );
      return host;
    };

    it("shows an image reference as the attachment's image, linked to the file", () => {
      const root = renderWith("![shot](/api/w/ws1/files/a1)");
      const img = root.querySelector('a[href="/api/w/ws1/files/a1"] img')!;
      expect(img.getAttribute("alt")).toBe("shot.png");
    });

    it("a linked attachment image or file renders one anchor, the link's", () => {
      for (const source of ["[![shot](/api/w/ws1/files/a1)](https://example.com/home)", "[![spec](/api/w/ws1/files/a2)](https://example.com/home)"]) {
        const root = renderWith(source);
        const links = root.querySelectorAll("a");
        expect(links).toHaveLength(1);
        expect(links[0]!.getAttribute("href")).toBe("https://example.com/home");
      }
      expect(renderWith("[![shot](/api/w/ws1/files/a1)](https://example.com/home)").querySelector("a img")).not.toBeNull();
    });

    it("shows a file link with the attachment's name and size", () => {
      const root = renderWith("[spec](/api/w/ws1/files/a2)");
      const link = root.querySelector('a[href="/api/w/ws1/files/a2"]')!;
      expect(link.textContent).toContain("spec.pdf");
      expect(link.textContent).toContain("2 KB");
    });

    it("plays a video reference", () => {
      const root = renderWith("[clip](/api/w/ws1/files/a4)");
      expect(root.querySelector("video[controls]")?.getAttribute("src")).toBe("/api/w/ws1/files/a4");
    });

    it("says Loading file, not File removed, for an id this client just uploaded", () => {
      const root = renderWith("![new](/api/w/ws1/files/a5)");
      expect(root.textContent).toContain("Loading file");
      expect(root.textContent).not.toContain("File removed");
    });

    it("gives a video reference a max width", () => {
      expect(renderWith("[clip](/api/w/ws1/files/a4)").querySelector("video")?.getAttribute("class")).toContain("max-w-full");
    });

    it("says File removed for an unknown id or another workspace, and requests nothing", () => {
      const root = renderWith("![gone](/api/w/ws1/files/a3) [other](/api/w/ws2/files/a2)");
      expect(root.textContent?.match(/File removed/g)).toHaveLength(2);
      expect(root.querySelector("img, a, video")).toBeNull();
    });

    it("opens the viewer on a plain click, and leaves a Ctrl-click to the browser", () => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const open = vi.fn();
      const host = document.createElement("div");
      document.body.append(host);
      const root = createRoot(host);
      act(() =>
        root.render(
          <FileContext.Provider value={{ ...resolver, open }}>
            <Markdown source="[spec](/api/w/ws1/files/a2) ![shot](/api/w/ws1/files/a1)" members={members} />
          </FileContext.Provider>,
        ),
      );
      const click = (el: Element, init: MouseEventInit) => {
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init });
        act(() => void el.dispatchEvent(event));
        return event;
      };
      const link = host.querySelector('a[href="/api/w/ws1/files/a1"]')!;
      const plain = click(link, {});
      expect(plain.defaultPrevented).toBe(true);
      expect(open).toHaveBeenCalledExactlyOnceWith("a1");
      open.mockClear();
      const ctrl = click(link, { ctrlKey: true });
      expect(ctrl.defaultPrevented).toBe(false);
      expect(open).not.toHaveBeenCalled();
      expect(click(host.querySelector('a[href="/api/w/ws1/files/a2"]')!, {}).defaultPrevented).toBe(true);
      act(() => root.unmount());
      host.remove();
    });

    it("keeps a file link as a plain link, and an image as an img, with no context", () => {
      const root = render("[spec](/api/w/ws1/files/a2) ![shot](/api/w/ws1/files/a1)");
      expect(root.querySelector("a")?.getAttribute("href")).toBe("/api/w/ws1/files/a2");
      expect(root.querySelector("img")?.getAttribute("src")).toBe("/api/w/ws1/files/a1");
    });
  });
});
