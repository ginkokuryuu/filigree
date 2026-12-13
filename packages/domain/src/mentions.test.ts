import { describe, expect, it } from "vitest";
import { mentionedUserIds, mentionPattern, mentionToken } from "./index";

describe("mentionedUserIds", () => {
  it("finds each @[Name](userId) token once, in order", () => {
    expect(mentionedUserIds("@[Ana](u-ana) and @[Bo Li](u-bo), again @[Ana](u-ana)")).toEqual(["u-ana", "u-bo"]);
  });
  it("ignores text that is not a whole token", () => {
    for (const body of ["@ana", "@[Ana]", "[Ana](u-ana)", "@[Ana] (u-ana)", "@[Ana](u ana)", "@[Ana]()", "@[An\na](u-ana)"]) {
      expect(mentionedUserIds(body), body).toEqual([]);
    }
  });
  it("reads a token inside other text and markdown", () => {
    expect(mentionedUserIds("cc:@[Ana](u-ana).\n> @[Bo](u-bo)")).toEqual(["u-ana", "u-bo"]);
  });
});

describe("mentionToken", () => {
  it("writes a token that mentionedUserIds reads back", () => {
    expect(mentionToken("Ana Ruiz", "u-ana")).toBe("@[Ana Ruiz](u-ana)");
    expect(mentionedUserIds(`hi ${mentionToken("Ana", "u-ana")}`)).toEqual(["u-ana"]);
  });
  it("drops the characters a name may not hold", () => {
    expect(mentionToken("Ana [ops]\nRuiz", "u-ana")).toBe("@[Ana [ops Ruiz](u-ana)");
  });
});

describe("mentionPattern", () => {
  it("matches each token with its name and id", () => {
    const found = Array.from("@[Ana](u-ana) and @[Bo Li](u-bo)".matchAll(mentionPattern()), (m) => [m[1], m[2]]);
    expect(found).toEqual([
      ["Ana", "u-ana"],
      ["Bo Li", "u-bo"],
    ]);
  });
});
