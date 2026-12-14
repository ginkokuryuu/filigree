import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadAttachment, uploadAvatar } from "./upload";

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const png = (name = "shot.png", size = 64) => new File([new Uint8Array(size).map((_, i) => PNG[i] ?? 0)], name, { type: "image/png" });

function answer(status: number, body: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
}

afterEach(() => vi.unstubAllGlobals());

describe("upload", () => {
  it("sends the File itself, with its name in X-Filename, and returns the row", async () => {
    const row = { id: "a1", name: "my shot.png" };
    const fetch = answer(201, row);
    vi.stubGlobal("fetch", fetch);
    const file = png("my shot.png");
    expect(await uploadAttachment("w 1", "i1", file, new AbortController().signal)).toEqual({ ok: true, value: row });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/w/w%201/issues/i1/attachments");
    expect(init.method).toBe("POST");
    // The File, not a stream: the browser sends it with a Content-Length.
    expect(init.body).toBe(file);
    expect((init.headers as Record<string, string>)["x-filename"]).toBe("my%20shot.png");
  });

  it("refuses a file over 10 MB or of another type before sending", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const signal = new AbortController().signal;
    const big = new File([new Uint8Array(10 * 1024 * 1024 + 1)], "big.png", { type: "image/png" });
    expect(await uploadAvatar(big, signal)).toEqual({ ok: false, message: "That file is over 10 MB. Choose a smaller one." });
    const svg = new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
    expect(await uploadAvatar(svg, signal)).toEqual({ ok: false, message: "That file isn't a PNG, JPEG, GIF or WebP image. Choose one that is." });
    const pdf = new File(["%PDF-"], "doc.pdf", { type: "application/pdf" });
    expect((await uploadAvatar(pdf, signal)).ok).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    // An attachment may be a PDF.
    vi.stubGlobal("fetch", answer(201, { id: "a1" }));
    expect((await uploadAttachment("w1", "i1", pdf, signal)).ok).toBe(true);
  });

  it.each([
    [400, { error: "invalid_filename" }, "That file name can't be used. Rename the file and try again."],
    [411, { error: "length_required" }, "The browser didn't send the file's size. Try again."],
    [413, { error: "too_large", maxBytes: 5 * 1024 * 1024 }, "That file is over 5 MB. Choose a smaller one."],
    [415, { error: "unsupported_type" }, "That file isn't a PNG, JPEG, GIF or WebP image, whatever its name says."],
    [429, { error: "attachments_limit", limit: "user_uploads_per_hour" }, "You've reached this hour's uploads. Try again in an hour."],
    [429, { error: "attachments_limit", limit: "deployment_uploads_per_day" }, "This Filigree has reached today's uploads. Try again tomorrow."],
    [429, { error: "attachments_limit", limit: "monthly_uploads" }, "This Filigree has reached this month's uploads."],
    [409, { error: "avatar_upload_in_progress" }, "Your previous picture is still uploading. Try again in a moment."],
    [501, { error: "attachments_disabled" }, "File uploads are turned off on this Filigree."],
    [503, { error: "quota_unavailable" }, "Uploads can't be counted right now. Try again in a moment."],
    [507, { error: "attachments_limit", limit: "storage" }, "This Filigree's file storage is full."],
    [500, { error: "internal" }, "The upload failed. Try again in a moment."],
  ])("maps %i to a message", async (status, body, message) => {
    vi.stubGlobal("fetch", answer(status, body));
    expect(await uploadAvatar(png(), new AbortController().signal)).toEqual({ ok: false, message });
  });

  it("a 2xx whose body is not the stored row (a proxy's or captive portal's page) is a failure", async () => {
    const failed = { ok: false, message: "The upload failed. Try again in a moment." };
    const page = vi.fn(async () => new Response("<html>Sign in to the Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } }));
    vi.stubGlobal("fetch", page);
    expect(await uploadAvatar(png(), new AbortController().signal)).toEqual(failed);
    expect(await uploadAttachment("w1", "i1", png(), new AbortController().signal)).toEqual(failed);
    // JSON, but not ours.
    vi.stubGlobal("fetch", answer(200, { ok: true }));
    expect(await uploadAvatar(png(), new AbortController().signal)).toEqual(failed);
    vi.stubGlobal("fetch", answer(201, ["a1"]));
    expect(await uploadAttachment("w1", "i1", png(), new AbortController().signal)).toEqual(failed);
    // The real answers pass.
    vi.stubGlobal("fetch", answer(200, { image: "/api/avatars/u1?v=2" }));
    expect(await uploadAvatar(png(), new AbortController().signal)).toEqual({ ok: true, value: { image: "/api/avatars/u1?v=2" } });
  });

  it("says so when the server can't be reached, and stays quiet when cancelled", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("Failed to fetch"))));
    expect(await uploadAvatar(png(), new AbortController().signal)).toEqual({
      ok: false,
      message: "Filigree can't reach the server. Check your connection and try again.",
    });
    const controller = new AbortController();
    controller.abort();
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new DOMException("aborted", "AbortError"))));
    expect(await uploadAvatar(png(), controller.signal)).toEqual({ ok: false, message: null });
  });
});
