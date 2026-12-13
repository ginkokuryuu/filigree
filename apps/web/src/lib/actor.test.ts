import type { Member } from "@filigree/domain";
import { describe, expect, it } from "vitest";
import { formatActor, parseActor } from "./actor";

const ana: Member = { userId: "u1", role: "member", name: "Ana Ruiz", image: null, joinedAt: 1 };
const members = new Map([[ana.userId, ana]]);

describe("formatActor", () => {
  it("formatActor shows the agent", () => {
    expect(formatActor({ userId: "u1", via: "Claude Code" }, members)).toBe("Ana Ruiz (via Claude Code)");
  });

  it("shows a person by name alone", () => {
    expect(formatActor({ userId: "u1", via: null }, members)).toBe("Ana Ruiz");
  });

  it("names someone who has left the workspace", () => {
    expect(formatActor({ userId: "gone", via: null }, members)).toBe("A former member");
    expect(formatActor({ userId: "gone", via: "Cursor" }, members)).toBe("A former member (via Cursor)");
  });
});

describe("parseActor", () => {
  it("reads the activity row's actor JSON", () => {
    expect(parseActor('{"userId":"u1","via":"Codex"}')).toEqual({ userId: "u1", via: "Codex" });
    expect(parseActor('{"userId":"u1","via":null}')).toEqual({ userId: "u1", via: null });
  });

  it("is null for anything else", () => {
    expect(parseActor("not json")).toBeNull();
    expect(parseActor('{"via":null}')).toBeNull();
    expect(parseActor('{"userId":"u1","via":3}')).toBeNull();
  });
});
