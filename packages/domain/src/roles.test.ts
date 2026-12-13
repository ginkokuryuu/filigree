import { describe, expect, it } from "vitest";
import { can, canEditComment, canRemoveAttachment, canSeeProject, type Action, type Role } from "./roles";

const ROLES: Role[] = ["owner", "admin", "member", "viewer"];
const ACTIONS: Action[] = [
  "issue.write",
  "issue.delete",
  "project.manage",
  "member.manage",
  "workspace.manage",
];

const ALLOWED: Record<Role, Action[]> = {
  viewer: [],
  member: ["issue.write", "issue.delete"],
  admin: ["issue.write", "issue.delete", "project.manage", "member.manage"],
  owner: ACTIONS,
};

describe("can", () => {
  const pairs = ROLES.flatMap((role) => ACTIONS.map((action) => [role, action] as const));
  it.each(pairs)("%s / %s", (role, action) => {
    expect(can(role, action)).toBe(ALLOWED[role].includes(action));
  });
});

describe("canSeeProject", () => {
  const cases = ROLES.flatMap((role) =>
    (["workspace", "private"] as const).flatMap((visibility) =>
      [true, false].map((isMember) => {
        const sees =
          role === "owner" || role === "admin" || visibility === "workspace" || isMember;
        return [role, visibility, isMember, sees] as const;
      }),
    ),
  );
  it.each(cases)("%s, %s project, project member=%s -> %s", (role, visibility, isMember, sees) => {
    const ids = new Set(isMember ? ["u1"] : ["someone-else"]);
    expect(canSeeProject({ userId: "u1", role }, { visibility }, ids)).toBe(sees);
  });
});

describe("canEditComment", () => {
  it("only the author, and only with issue.write", () => {
    expect(canEditComment({ userId: "u1", role: "member" }, { authorId: "u1" })).toBe(true);
    expect(canEditComment({ userId: "u1", role: "owner" }, { authorId: "u2" })).toBe(false);
    expect(canEditComment({ userId: "u1", role: "viewer" }, { authorId: "u1" })).toBe(false);
  });
});

describe("canRemoveAttachment", () => {
  it("the uploader, or any role that may edit the issue", () => {
    expect(canRemoveAttachment({ userId: "u1", role: "member" }, { uploaderId: "u1" })).toBe(true);
    expect(canRemoveAttachment({ userId: "u1", role: "member" }, { uploaderId: "u2" })).toBe(true);
    expect(canRemoveAttachment({ userId: "u1", role: "admin" }, { uploaderId: "u2" })).toBe(true);
    // A viewer removes only what they uploaded (before they became a viewer).
    expect(canRemoveAttachment({ userId: "u1", role: "viewer" }, { uploaderId: "u1" })).toBe(true);
    expect(canRemoveAttachment({ userId: "u1", role: "viewer" }, { uploaderId: "u2" })).toBe(false);
  });
});
