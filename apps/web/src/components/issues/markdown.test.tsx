import type { Member } from "@filigree/domain";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Markdown } from "./markdown";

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
});
