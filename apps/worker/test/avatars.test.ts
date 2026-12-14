// Task 2.3: uploaded avatars through the R2 binding. The same guards as attachments, one object per user,
// served only to users who share a workspace, every read counted.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { readUsage } from "../src/quota/object";
import { quotaStub } from "../src/quota/stub";
import { workspaceStub } from "../src/workspace/cross-project";
import { addMember, createWorkspace, ORIGIN, resetQuota, sampleFile, signIn, SIGNATURES } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
/** Bindings and vars to override for one request; `undefined` removes one (`FILES: undefined`: no R2). */
type EnvOverrides = { [K in keyof Env]?: Env[K] | undefined };
const envWith = (over: EnvOverrides = {}) => ({ ...env, ...over }) as unknown as Env;

async function putAvatar(cookie: string, bytes: Uint8Array, over: EnvOverrides = {}): Promise<Response> {
  return app.fetch(
    new Request(`${ORIGIN}/api/me/avatar`, {
      method: "PUT",
      headers: { cookie, origin: ORIGIN, "content-length": String(bytes.length), "content-type": "image/png" },
      body: bytes,
    }),
    envWith(over),
  );
}

async function uploadAvatar(cookie: string, bytes: Uint8Array): Promise<string> {
  const res = await putAvatar(cookie, bytes);
  if (res.status !== 200) throw new Error(`PUT /api/me/avatar → ${res.status} ${await res.text()}`);
  return ((await res.json()) as { image: string }).image;
}

const get = async (path: string, cookie: string, over: EnvOverrides = {}) =>
  app.fetch(new Request(`${ORIGIN}${path}`, { headers: { cookie } }), envWith(over));

type Me = { user: { id: string; image: string | null; providerImage: string | null }; features: { attachments: boolean } };
/** The user's avatar objects in R2, by key: one per version (`avatars/<userId>/<version>`). */
async function objectsOf(userId: string): Promise<Record<string, number>> {
  const listed = await env.FILES!.list({ prefix: `avatars/${userId}` });
  return Object.fromEntries(listed.objects.map((o) => [o.key, o.size]));
}
const versionOf = (url: string) => Number(new URL(url, ORIGIN).searchParams.get("v"));

const me = async (cookie: string, over: EnvOverrides = {}) => (await (await get("/api/me", cookie, over)).json()) as Me;
const usage = () => runInDurableObject(quotaStub(env), (_i, state) => readUsage(state.storage.sql, Date.now()));

beforeEach(resetQuota);
afterEach(() => {
  vi.restoreAllMocks();
});

describe("avatars", () => {
  it("an avatar is served only to users who share a workspace", async () => {
    const owner = uid("owner");
    const { workspaceId } = await createWorkspace(owner);
    const ownerCookie = (await signIn(owner)).cookie;
    const teammate = await addMember(workspaceId, uid("teammate"));
    const stranger = (await signIn(uid("stranger"))).cookie;
    const bytes = sampleFile(SIGNATURES.png, 2048);
    const url = await uploadAvatar(ownerCookie, bytes);
    expect(url).toMatch(new RegExp(`^/api/avatars/${owner}\\?v=\\d+$`));

    for (const cookie of [ownerCookie, teammate]) {
      const res = await get(url, cookie);
      expect(res.status).toBe(200);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
      expect(Object.fromEntries(res.headers)).toMatchObject({
        "content-type": "image/png",
        "x-content-type-options": "nosniff",
        "content-security-policy": "sandbox; default-src 'none'",
        "cache-control": "private, max-age=31536000, immutable",
      });
      expect(res.headers.get("content-disposition")).toMatch(/^inline; /);
    }
    expect((await get(url, stranger)).status).toBe(404);
    // Signed out: no avatar at all.
    expect((await app.fetch(new Request(`${ORIGIN}${url}`), env)).status).toBe(401);
  });

  it("a new avatar changes the URL; an older URL serves the current avatar", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    const cookie = (await signIn(owner)).cookie;
    const first = await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 300));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await uploadAvatar(cookie, sampleFile(SIGNATURES.jpeg, 500));
    expect(second).not.toBe(first);
    const res = await get(second, cookie);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    // A workspace's copy of the older URL (`members.image`) still shows a picture: the current one.
    const old = await get(first, cookie);
    expect(old.status).toBe(200);
    expect(old.headers.get("content-type")).toBe("image/jpeg");
    expect((await me(cookie)).user.image).toBe(second);
    // Stored bytes moved by the new size minus the old: the old version's object was deleted, one is left.
    expect((await usage()).storedBytes).toBe(500);
    expect(await objectsOf(owner)).toEqual({ [`avatars/${owner}/${versionOf(second)}`]: 500 });
  });

  it("concurrent avatar uploads leave stored bytes equal to the size of the one remaining object", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    const cookie = (await signIn(owner)).cookie;
    await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 9000));
    // The first replacement is held inside its put, so the others certainly overlap it.
    const real = env.FILES!;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let entered!: () => void;
    const inPut = new Promise<void>((resolve) => (entered = resolve));
    const held = {
      put: async (key: string, value: ReadableStream, options?: R2PutOptions) => {
        entered();
        await gate;
        return real.put(key, value, options);
      },
      delete: (key: string) => real.delete(key),
    } as unknown as R2Bucket;
    const first = putAvatar(cookie, sampleFile(SIGNATURES.png, 100), { FILES: held });
    await inPut;
    const others = await Promise.all([200, 300, 400, 500].map((size) => putAvatar(cookie, sampleFile(SIGNATURES.png, size))));
    for (const r of others) {
      expect(r.status).toBe(409);
      expect(await r.json()).toEqual({ error: "avatar_upload_in_progress" });
    }
    open();
    const won = await first;
    expect(won.status).toBe(200);
    const { image } = (await won.json()) as { image: string };
    expect(await objectsOf(owner)).toEqual({ [`avatars/${owner}/${versionOf(image)}`]: 100 });
    expect((await usage()).storedBytes).toBe(100);
    // Unlocked: sequential replacements stay exact.
    await uploadAvatar(cookie, sampleFile(SIGNATURES.gif, 777));
    expect((await usage()).storedBytes).toBe(777);
  });

  it("a failed replacement keeps the current avatar, its bytes counted, and unlocks", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    const cookie = (await signIn(owner)).cookie;
    const current = await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 600));
    const real = env.FILES!;
    const failing = {
      put: async (key: string, value: ReadableStream) => {
        await real.put(key, value);
        throw new Error("R2 is down");
      },
      delete: (key: string) => real.delete(key),
    } as unknown as R2Bucket;
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await putAvatar(cookie, sampleFile(SIGNATURES.png, 300), { FILES: failing })).status).toBe(502);
    expect(spy).toHaveBeenCalled();
    // Only the failed upload's own key went: the current avatar is still served, and still counted.
    expect(await objectsOf(owner)).toEqual({ [`avatars/${owner}/${versionOf(current)}`]: 600 });
    expect((await usage()).storedBytes).toBe(600);
    expect((await me(cookie)).user.image).toBe(current);
    expect((await get(current, cookie)).status).toBe(200);
    // Not locked: the next upload replaces it exactly.
    const next = await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 250));
    expect((await usage()).storedBytes).toBe(250);
    expect(await objectsOf(owner)).toEqual({ [`avatars/${owner}/${versionOf(next)}`]: 250 });
  });

  it("an avatar stored before versions had keys is still served, and its key goes on replacement", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    const cookie = (await signIn(owner)).cookie;
    const bytes = sampleFile(SIGNATURES.png, 321);
    await env.FILES!.put(`avatars/${owner}`, bytes, { httpMetadata: { contentType: "image/png" } });
    await env.DB.prepare("UPDATE user SET avatar_version = 42, avatar_size = 321 WHERE id = ?").bind(owner).run();
    const old = await get(`/api/avatars/${owner}?v=42`, cookie);
    expect(old.status).toBe(200);
    expect(new Uint8Array(await old.arrayBuffer())).toEqual(bytes);
    const next = await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 200));
    expect(await objectsOf(owner)).toEqual({ [`avatars/${owner}/${versionOf(next)}`]: 200 });
  });

  it("avatar reads are counted, and at the cap answer 503", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    const cookie = (await signIn(owner)).cookie;
    const url = await uploadAvatar(cookie, sampleFile(SIGNATURES.png, 300));
    const lowered = { MONTHLY_DOWNLOADS: "2" };
    expect((await get(url, cookie, lowered)).status).toBe(200);
    expect((await get(url, cookie, lowered)).status).toBe(200);
    const res = await get(url, cookie, lowered);
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "attachments_limit", limit: "monthly_downloads" });
  });

  it("images only, under the same caps", async () => {
    const cookie = (await signIn(uid("user"))).cookie;
    expect((await putAvatar(cookie, sampleFile(SIGNATURES.pdf, 300))).status).toBe(415);
    expect((await putAvatar(cookie, sampleFile(SIGNATURES.svg, 300))).status).toBe(415);
    expect((await putAvatar(cookie, sampleFile(SIGNATURES.mp4, 300))).status).toBe(415);
    expect((await putAvatar(cookie, sampleFile(SIGNATURES.png, 300), { MAX_FILE_BYTES: "299" })).status).toBe(413);
    const limited = await putAvatar(cookie, sampleFile(SIGNATURES.png, 300), { USER_UPLOADS_PER_HOUR: "0" });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: "attachments_limit", limit: "user_uploads_per_hour" });
    expect((await usage()).storedBytes).toBe(0);
  });

  it("GET /api/me reports the avatar as the image while R2 is on, and the provider's otherwise", async () => {
    const owner = uid("owner");
    await createWorkspace(owner);
    await env.DB.prepare("UPDATE user SET image = ? WHERE id = ?").bind("https://provider.example/me.png", owner).run();
    const cookie = (await signIn(owner)).cookie;
    expect(await me(cookie)).toMatchObject({
      user: { image: "https://provider.example/me.png", providerImage: "https://provider.example/me.png" },
      features: { attachments: true },
    });

    const url = await uploadAvatar(cookie, sampleFile(SIGNATURES.gif, 300));
    expect(await me(cookie)).toMatchObject({ user: { image: url, providerImage: "https://provider.example/me.png" } });
    // The provider's picture is never overwritten.
    const row = await env.DB.prepare("SELECT image FROM user WHERE id = ?").bind(owner).first<{ image: string }>();
    expect(row?.image).toBe("https://provider.example/me.png");

    expect(await me(cookie, { FILES: undefined })).toMatchObject({
      user: { image: "https://provider.example/me.png", providerImage: "https://provider.example/me.png" },
      features: { attachments: false },
    });
  });

  it("a workspace joined after the upload copies the avatar; one joined before keeps its copy", async () => {
    const user = uid("user");
    const cookie = (await signIn(user)).cookie;
    const before = await app.fetch(
      new Request(`${ORIGIN}/api/workspaces`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ name: "Before", slug: uid("before"), firstProject: { key: "WEB", name: "Web" } }),
      }),
      env,
    );
    const { id: beforeId } = (await before.json()) as { id: string };
    const url = await uploadAvatar(cookie, sampleFile(SIGNATURES.webp, 300));
    const after = await app.fetch(
      new Request(`${ORIGIN}/api/workspaces`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ name: "After", slug: uid("after"), firstProject: { key: "WEB", name: "Web" } }),
      }),
      env,
    );
    const { id: afterId } = (await after.json()) as { id: string };
    const imageIn = (workspaceId: string) =>
      runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
        state.storage.sql.exec<{ image: string | null }>("SELECT image FROM members WHERE user_id = ?", user).one().image,
      );
    expect(await imageIn(beforeId)).toBeNull();
    expect(await imageIn(afterId)).toBe(url);
  });
});
