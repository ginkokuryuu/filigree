// Task 2.3: an avatar uploaded in Settings → Profile, through the Worker into R2 (Miniflare's local R2,
// `wrangler dev --env local`), renders on the page and in the sidebar.
import { deflateSync } from "node:zlib";
import { expect, openLive, test } from "./fixtures";

/** A real 8×8 PNG (one solid water-blue square), so the browser can decode and draw it. */
function png(): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([length, body, sum]);
  };
  const size = 8;
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // truecolour
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: size }, () => [0x2b, 0x7b, 0xb9]).flat())]);
  const pixels = Buffer.concat(Array.from({ length: size }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("an avatar uploaded in Settings → Profile renders", async ({ team }) => {
  const { a } = team;
  await openLive(a.page, `/w/${team.slug}/settings/profile`);
  const section = a.page.getByRole("region", { name: "Picture" });
  await expect(section.getByRole("button", { name: "Upload a picture" })).toBeVisible();

  await section.locator('input[type="file"]').setInputFiles({ name: "me.png", mimeType: "image/png", buffer: png() });
  await expect(section.getByRole("button", { name: "Replace picture" })).toBeVisible({ timeout: 10_000 });

  // The picture on the page and in the sidebar footer: served by the Worker from R2, decoded and drawn.
  const shown = section.locator('img[src^="/api/avatars/"]');
  await expect(shown).toBeVisible();
  await expect.poll(() => shown.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth)).toBe(8);
  const src = await shown.getAttribute("src");
  expect(src).toMatch(new RegExp(`^/api/avatars/${a.userId}\\?v=\\d+$`));
  // Twice: here and in the sidebar footer.
  await expect(a.page.locator(`img[src="${src}"]`)).toHaveCount(2);

  // It stays after a reload (`GET /api/me` reports it).
  await a.page.reload();
  await expect(a.page.getByRole("region", { name: "Picture" }).locator(`img[src="${src}"]`)).toBeVisible({ timeout: 15_000 });
});
