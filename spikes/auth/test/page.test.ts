// Fix round 1 lesson: the page's inline script was never parsed, and a "\n" inside the PAGE template literal
// became a raw newline in a JS string, so a SyntaxError disabled every button on staging. This parses it.
import { expect, it } from "vitest";
import { PAGE } from "../src/page";

it("the page's inline script parses", () => {
  const scripts = [...PAGE.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
  expect(scripts.length).toBeGreaterThan(0);
  for (const s of scripts) expect(() => new Function(s)).not.toThrow();
});
