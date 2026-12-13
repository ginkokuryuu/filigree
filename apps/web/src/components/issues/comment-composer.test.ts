import type { Member } from "@filigree/domain";
import { describe, expect, it } from "vitest";
import { bodyOf, draftOf, mentionQuery } from "./comment-composer";

const member = (userId: string, name: string): Member => ({ userId, role: "member", name, image: null, joinedAt: 1 });

describe("comment composer text", () => {
  it("turns the mentions the picker inserted into tokens, and back", () => {
    const mentions = new Map([["Ana Ruiz", "u-ana"]]);
    const body = bodyOf({ text: "Thanks @Ana Ruiz, and @Ana alone", mentions });
    expect(body).toBe("Thanks @[Ana Ruiz](u-ana), and @Ana alone");
    expect(draftOf(body, new Map([["u-ana", member("u-ana", "Ana Ruiz")]]))).toEqual({ text: "Thanks @Ana Ruiz, and @Ana alone", mentions });
  });

  it("leaves an @Name inside code as written", () => {
    const mentions = new Map([["Ana", "u-ana"]]);
    expect(bodyOf({ text: "`@Ana` and\n```\n@Ana\n```\nbut @Ana", mentions })).toBe("`@Ana` and\n```\n@Ana\n```\nbut @[Ana](u-ana)");
  });

  it("keeps the second of two members with one name as its token, so neither is lost", () => {
    const members = new Map([
      ["u-1", member("u-1", "Sam Lee")],
      ["u-2", member("u-2", "Sam Lee")],
    ]);
    const draft = draftOf("@[Sam Lee](u-1) and @[Sam Lee](u-2)", members);
    expect(draft.text).toBe("@Sam Lee and @[Sam Lee](u-2)");
    expect(bodyOf(draft)).toBe("@[Sam Lee](u-1) and @[Sam Lee](u-2)");
  });

  it("finds the mention being typed before the caret", () => {
    expect(mentionQuery("hi @an", 6)).toEqual({ start: 3, query: "an" });
    expect(mentionQuery("hi @Ana Ru", 10)).toEqual({ start: 3, query: "Ana Ru" });
    expect(mentionQuery("mail me@example.com", 19)).toBeNull();
  });
});
