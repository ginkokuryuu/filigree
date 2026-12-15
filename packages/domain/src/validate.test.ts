import { describe, expect, it } from "vitest";
import { agentClientName, attachmentName, commentBody, storedFileName, issueDescription, ISSUE_TEXT_MAX_BYTES, issueTextError, issueTextTooLong, utf8Length, issuePriority, issueTitle, labelColor, labelName, labelNameKey } from "./validate";
import { ATTACHMENT_MAX_BYTES, ATTACHMENT_TYPES, AVATAR_TYPES, DEFAULT_WORKFLOW_STATES, LABEL_COLORS } from "./entities";

describe("issueTitle", () => {
  it("rejects whitespace-only", () => {
    expect(() => issueTitle.parse("  ")).toThrow();
  });
  it("trims", () => {
    expect(issueTitle.parse("  hi ")).toBe("hi");
  });
  it("accepts 255 chars, rejects 256", () => {
    expect(issueTitle.parse("a".repeat(255))).toHaveLength(255);
    expect(() => issueTitle.parse("a".repeat(256))).toThrow();
  });
});

describe("issueTextError", () => {
  it("counts the title and the description together, in UTF-8 bytes", () => {
    expect(issueTextError("Title", "x".repeat(ISSUE_TEXT_MAX_BYTES - 5))).toBeNull();
    expect(issueTextError("Title", "x".repeat(ISSUE_TEXT_MAX_BYTES - 4))).toBe(issueTextTooLong(ISSUE_TEXT_MAX_BYTES + 1));
    expect(issueTextTooLong(50_001)).toBe("An issue's title and description together hold at most 50,000 bytes of text (UTF-8); this one would hold 50,001: shorten it");
    expect(utf8Length("é日𝄞")).toBe(9);
  });
});

describe("issueDescription", () => {
  it("accepts ISSUE_TEXT_MAX_BYTES of UTF-8, rejects one byte more with the shared message (final review follow-up)", () => {
    expect(issueDescription.parse("a".repeat(ISSUE_TEXT_MAX_BYTES))).toHaveLength(ISSUE_TEXT_MAX_BYTES);
    expect(() => issueDescription.parse("a".repeat(ISSUE_TEXT_MAX_BYTES + 1))).toThrow();
    // Bytes, not characters: 25,000 two-byte letters fit, one more does not.
    expect(issueDescription.safeParse("é".repeat(ISSUE_TEXT_MAX_BYTES / 2)).success).toBe(true);
    const over = issueDescription.safeParse(`${"é".repeat(ISSUE_TEXT_MAX_BYTES / 2)}x`);
    expect(over.success).toBe(false);
    expect(over.error?.issues[0]?.message).toBe(issueTextTooLong(ISSUE_TEXT_MAX_BYTES + 1));
  });
  it("accepts empty", () => {
    expect(issueDescription.parse("")).toBe("");
  });
});

describe("DEFAULT_WORKFLOW_STATES", () => {
  it("lists the seven default states in order", () => {
    expect(DEFAULT_WORKFLOW_STATES.map((s) => [s.name, s.category])).toEqual([
      ["Backlog", "backlog"],
      ["Todo", "unstarted"],
      ["In Progress", "started"],
      ["Review", "started"],
      ["Feedback", "started"],
      ["Done", "completed"],
      ["Canceled", "canceled"],
    ]);
  });
});

describe("commentBody", () => {
  it("accepts 1 and 100,000 chars, rejects empty, whitespace-only and 100,001", () => {
    expect(commentBody.parse("a")).toBe("a");
    expect(commentBody.parse("a".repeat(100_000))).toHaveLength(100_000);
    for (const bad of ["", "   \n", "a".repeat(100_001)]) expect(() => commentBody.parse(bad)).toThrow();
  });
  it("keeps leading spaces (markdown)", () => {
    expect(commentBody.parse("    code")).toBe("    code");
  });
});

describe("labelName", () => {
  it("trims; accepts 50 chars, rejects empty and 51", () => {
    expect(labelName.parse("  bug ")).toBe("bug");
    expect(labelName.parse("a".repeat(50))).toHaveLength(50);
    for (const bad of ["", "  ", "a".repeat(51)]) expect(() => labelName.parse(bad)).toThrow();
  });
  it("labelNameKey compares case-insensitively", () => {
    expect(labelNameKey(" Bug")).toBe(labelNameKey("bUG "));
    expect(labelNameKey("Ärger")).toBe(labelNameKey("ärger"));
  });
  it("labelNameKey treats composed and decomposed accents as one name (NFC)", () => {
    const composed = "Café";
    const decomposed = "Café";
    expect(composed).not.toBe(decomposed);
    expect(labelNameKey(composed)).toBe(labelNameKey(decomposed));
    expect(labelNameKey(` ${decomposed.toUpperCase()} `)).toBe("café");
  });
});

describe("labelColor and issuePriority", () => {
  it("accept palette keys and 0-4 only", () => {
    for (const key of LABEL_COLORS) expect(labelColor.parse(key)).toBe(key);
    expect(() => labelColor.parse("#ff0000")).toThrow();
    for (const p of [0, 1, 2, 3, 4]) expect(issuePriority.parse(p)).toBe(p);
    for (const bad of [-1, 5, 1.5, "1"]) expect(() => issuePriority.parse(bad)).toThrow();
  });
  it("LABEL_COLORS is the legend's ten keys, in order", () => {
    expect(LABEL_COLORS).toEqual(["grey", "red", "orange", "amber", "olive", "green", "teal", "blue", "brown", "rose"]);
  });
});

describe("attachments", () => {
  it("attachmentName: 1-255 characters, no control characters or path separators, kept as written", () => {
    expect(attachmentName.parse("Screenshot 2026-12-13 at 10.42.png")).toBe("Screenshot 2026-12-13 at 10.42.png");
    expect(attachmentName.parse("  spaced.pdf ")).toBe("  spaced.pdf ");
    expect(attachmentName.parse("ü".repeat(255))).toHaveLength(255);
    // Counted in characters, not UTF-16 units: 255 emoji fit.
    expect(attachmentName.parse("😀".repeat(255))).toBe("😀".repeat(255));
    const bad = ["", "a".repeat(256), "😀".repeat(256), "a/b.png", "a\\b.png", "a\tb", "a\u0000b", "a\u007fb", "a\u0085b", "line\nbreak"];
    for (const name of bad) expect(() => attachmentName.parse(name), JSON.stringify(name)).toThrow();
  });
  it("the limits and the type allowlists (decision 0006)", () => {
    expect(ATTACHMENT_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(ATTACHMENT_TYPES).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp", "video/mp4", "video/webm", "application/pdf"]);
    expect(AVATAR_TYPES).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp"]);
  });
});

describe("storedFileName", () => {
  it("keeps an extension of the sniffed type, any case, and appends the right one otherwise", () => {
    expect(storedFileName("Shot.PNG", "image/png")).toBe("Shot.PNG");
    expect(storedFileName("photo.jpeg", "image/jpeg")).toBe("photo.jpeg");
    expect(storedFileName("photo.jpg", "image/jpeg")).toBe("photo.jpg");
    expect(storedFileName("invoice.bat", "application/pdf")).toBe("invoice.bat.pdf");
    expect(storedFileName("report", "application/pdf")).toBe("report.pdf");
    expect(storedFileName("clip.mov", "video/mp4")).toBe("clip.mov.mp4");
    expect(storedFileName(".pdf", "application/pdf")).toBe(".pdf.pdf");
  });

  it("strips bidi and control characters, and trailing dots and spaces", () => {
    // U+202E shows the rest right to left: `invoice\u202efdp.bat` reads as `invoicetab.pdf`.
    expect(storedFileName("invoice\u202efdp.bat", "application/pdf")).toBe("invoicefdp.bat.pdf");
    expect(storedFileName("a\u200e\u200f\u061c\u2066b\u2069.png", "image/png")).toBe("ab.png");
    expect(storedFileName("tab\there\u0085.png", "image/png")).toBe("tabhere.png");
    expect(storedFileName("evil.pdf. . ", "application/pdf")).toBe("evil.pdf");
    expect(storedFileName("\u202e", "image/png")).toBe("file.png");
  });

  it("stays within 255 code points", () => {
    const long = storedFileName(`${"é".repeat(255)}`, "application/pdf");
    expect([...long]).toHaveLength(255);
    expect(long.endsWith(".pdf")).toBe(true);
  });
});

describe("a bidi character in an upload name", () => {
  it("an upload name with a bidi override is refused nowhere and cleaned when stored", () => {
    const name = "report\u202egnp.exe";
    expect(attachmentName.safeParse(name).success).toBe(true);
    expect(storedFileName(name, "image/png")).toBe("reportgnp.exe.png");
  });
});

describe("agentClientName", () => {
  it("strips bidi and control characters, folds whitespace and caps at 50 code points", () => {
    expect(agentClientName("Claude Code")).toBe("Claude Code");
    expect(agentClientName("Claude\u202e edoC")).toBe("Claude edoC");
    expect(agentClientName("  a\tb\n\u0085c  ")).toBe("a b c");
    expect([...agentClientName("é".repeat(80))]).toHaveLength(50);
    expect(agentClientName(`${"x".repeat(49)} y`)).toBe("x".repeat(49));
  });

  it("names an agent without a usable name", () => {
    expect(agentClientName(undefined)).toBe("Unnamed agent");
    expect(agentClientName("\u202e\u0000 ")).toBe("Unnamed agent");
  });
});
