import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { db } from "../src/db";
import { account, user, workspaceMemberships, workspaces } from "../src/db/schema";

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
});
