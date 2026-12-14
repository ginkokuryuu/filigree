import { describe, expect, it } from "vitest";
import { insertBlock, parseFileUrl, referenceFor, replaceFirst, uploadingPlaceholder } from "./file-references";

describe("file references", () => {
  it("writes an image as an image reference and any other file as a link", () => {
    expect(referenceFor("ws1", { id: "a1", name: "shot.png", contentType: "image/png" })).toBe("![shot.png](/api/w/ws1/files/a1)");
    expect(referenceFor("ws1", { id: "a2", name: "spec.pdf", contentType: "application/pdf" })).toBe("[spec.pdf](/api/w/ws1/files/a2)");
  });

  it("escapes backslashes and brackets in the name, and turns line breaks into a space", () => {
    const ref = referenceFor("ws1", { id: "a1", name: "a]b[c\\d\ne", contentType: "application/pdf" });
    expect(ref).toBe("[a\\]b\\[c\\\\d e](/api/w/ws1/files/a1)");
  });

  it("parses a file URL back, decoding it, and rejects anything else", () => {
    expect(parseFileUrl("/api/w/ws%201/files/a1")).toEqual({ workspaceId: "ws 1", attachmentId: "a1" });
    expect(parseFileUrl("https://x/api/w/a/files/b")).toBeNull();
    expect(parseFileUrl("/api/w/a/files/b/c")).toBeNull();
  });

  it("names the uploading placeholder", () => {
    expect(uploadingPlaceholder("x.png")).toBe("![Uploading x.png\u2026]()");
  });

  it("escapes the name in the placeholder as in a reference", () => {
    expect(uploadingPlaceholder("a]b[c\\d\ne.png")).toBe("![Uploading a\\]b\\[c\\\\d e.png\u2026]()");
  });

  it("inserts a block on its own line", () => {
    expect(insertBlock("ab", 1, 1, "X")).toEqual({ text: "a\nX\nb", caret: 4 });
    expect(insertBlock("", 0, 0, "X")).toEqual({ text: "X\n", caret: 2 });
    expect(insertBlock("a\n", 2, 2, "X")).toEqual({ text: "a\nX\n", caret: 4 });
    expect(insertBlock("a\nb", 2, 2, "X")).toEqual({ text: "a\nX\nb", caret: 4 });
  });

  it("replaces the first occurrence, dropping its line when the replacement is empty", () => {
    expect(replaceFirst("P\nrest", "P", "")).toBe("rest");
    expect(replaceFirst("q", "P", "R")).toBe("q");
    expect(replaceFirst("P and P", "P", "R")).toBe("R and P");
  });
});
