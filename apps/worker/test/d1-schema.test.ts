import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { db } from "../src/db";
import { account, invites, user, workspaceMemberships, workspaces } from "../src/db/schema";

const now = 1_700_000_000_000;

async function addUser(id: string) {
  await db(env).insert(user).values({
    id,
    email: `${id}@example.com`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
}

describe("d1 schema", () => {
  it("stores a workspace and a membership", async () => {
    await addUser("u-ws");
    await db(env)
      .insert(workspaces)
      .values({ id: "w1", name: "Acme", slug: "acme", createdBy: "u-ws", createdAt: now });
    await db(env).insert(workspaceMemberships).values({ workspaceId: "w1", userId: "u-ws" });

    const rows = await db(env).select().from(workspaceMemberships);
    expect(rows).toEqual([{ workspaceId: "w1", userId: "u-ws" }]);
  });

  it("rejects a duplicate workspace slug", async () => {
    await addUser("u-slug");
    const row = { name: "Dup", slug: "dup", createdBy: "u-slug", createdAt: now };
    await db(env)
      .insert(workspaces)
      .values({ id: "w-a", ...row });
    await expect(
      db(env)
        .insert(workspaces)
        .values({ id: "w-b", ...row }),
    ).rejects.toThrow();
  });

  it("rejects a duplicate (provider_id, account_id) account", async () => {
    await addUser("u-acc1");
    await addUser("u-acc2");
    const row = { providerId: "github", accountId: "12345", createdAt: now };
    await db(env)
      .insert(account)
      .values({ id: "a1", userId: "u-acc1", ...row });
    await expect(
      db(env)
        .insert(account)
        .values({ id: "a2", userId: "u-acc2", ...row }),
    ).rejects.toThrow();
  });

  it("rejects a duplicate user email", async () => {
    await addUser("u-email1");
    await expect(
      db(env).insert(user).values({ id: "u-email2", email: "u-email1@example.com", emailVerified: true, createdAt: now, updatedAt: now }),
    ).rejects.toThrow();
  });

  const invite = (id: string, workspaceId: string, tokenHash: string, createdBy: string) => ({
    id,
    workspaceId,
    tokenHash,
    role: "member" as const,
    createdBy,
    createdAt: now,
    expiresAt: now + 1,
  });

  it("rejects a duplicate invite token_hash", async () => {
    await addUser("u-inv");
    await db(env).insert(workspaces).values({ id: "w-inv", name: "Inv", slug: "inv", createdBy: "u-inv", createdAt: now });
    await db(env).insert(invites).values(invite("i1", "w-inv", "hash-1", "u-inv"));
    await expect(db(env).insert(invites).values(invite("i2", "w-inv", "hash-1", "u-inv"))).rejects.toThrow();
  });

  it("the named CHECK refuses more sign-ups than max_uses", async () => {
    await addUser("u-chk");
    await db(env).insert(workspaces).values({ id: "w-chk", name: "Chk", slug: "chk", createdBy: "u-chk", createdAt: now });
    await db(env).insert(invites).values({ ...invite("i-chk", "w-chk", "hash-chk", "u-chk"), maxUses: 1, signups: 1 });
    await expect(env.DB.prepare("UPDATE invites SET signups = signups + 1 WHERE id = ?").bind("i-chk").run()).rejects.toThrow(
      /CHECK constraint failed: invites_signups_max/,
    );
    // No limit: any number.
    await db(env).insert(invites).values({ ...invite("i-open", "w-chk", "hash-open", "u-chk"), signups: 50 });
  });

  it("memberships and invites cascade from their workspace and user", async () => {
    for (const id of ["u-own", "u-mem"]) await addUser(id);
    await db(env).insert(workspaces).values({ id: "w-cas", name: "Cas", slug: "cas", createdBy: "u-own", createdAt: now });
    await db(env).insert(workspaceMemberships).values([
      { workspaceId: "w-cas", userId: "u-own" },
      { workspaceId: "w-cas", userId: "u-mem" },
    ]);
    await db(env).insert(invites).values(invite("i-cas", "w-cas", "hash-cas", "u-mem"));

    // Deleting a user drops their memberships and the invites they created.
    await env.DB.prepare("DELETE FROM user WHERE id = ?").bind("u-mem").run();
    const members = () => env.DB.prepare("SELECT user_id FROM workspace_memberships WHERE workspace_id = ?").bind("w-cas").all();
    expect((await members()).results).toEqual([{ user_id: "u-own" }]);
    expect((await env.DB.prepare("SELECT id FROM invites WHERE id = ?").bind("i-cas").all()).results).toEqual([]);

    // Deleting the workspace drops the rest.
    await db(env).insert(invites).values(invite("i-cas2", "w-cas", "hash-cas2", "u-own"));
    await env.DB.prepare("DELETE FROM workspaces WHERE id = ?").bind("w-cas").run();
    expect((await members()).results).toEqual([]);
    expect((await env.DB.prepare("SELECT id FROM invites WHERE workspace_id = ?").bind("w-cas").all()).results).toEqual([]);
  });
});
