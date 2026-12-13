import { describe, expect, it } from "vitest";
import { mentionedUserIds } from "./index";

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
