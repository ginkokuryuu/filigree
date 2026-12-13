// The counted upload body (Task 2.3): the bytes read for sniffing, then the rest of the request body,
// piped into a `FixedLengthStream` of the declared `Content-Length`. R2 gets a stream of known length,
// and the bytes are counted again on the way: a body longer or shorter than declared errors the stream,
// which aborts the put, so no object is stored under a size the quota object did not reserve.

/** The request body ended before, or ran past, its declared `Content-Length`. */
export class BodyLengthError extends Error {
  constructor() {
    super("the body does not match its Content-Length");
  }
}

/**
 * Reads `body` until at least `want` bytes have arrived or it ends. Returns those bytes (the last chunk
 * whole, so possibly more than `want`) and the body, left unlocked to be piped on from where it stopped.
 */
export async function readHead(
  body: ReadableStream<Uint8Array> | null,
  want: number,
): Promise<{ head: Uint8Array; rest: ReadableStream<Uint8Array> | null }> {
  if (body === null) return { head: new Uint8Array(0), rest: null };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let done = false;
  while (size < want) {
    const next = await reader.read();
    if (next.done) {
      done = true;
      break;
    }
    chunks.push(next.value);
    size += next.value.byteLength;
  }
  reader.releaseLock();
  const head = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    head.set(chunk, at);
    at += chunk.byteLength;
  }
  return { head, rest: done ? null : body };
}

/**
 * Whether `e` is the `FixedLengthStream`'s own refusal: more bytes than declared were written, or it was
 * closed short. workerd raises these as TypeErrors naming the stream; the put rejects with the same error
 * (or the pipe does), whichever settles first.
 */
function isLengthError(e: unknown): boolean {
  return e instanceof TypeError && e.message.includes("FixedLengthStream");
}

/**
 * Stores `head` and then `rest` under `key` as exactly `length` bytes. The rest is piped natively (no
 * per-chunk JavaScript), which keeps a 10 MiB upload's CPU time low. Throws `BodyLengthError` when the
 * body does not match `length`, or the put's own error when R2 fails; either way the caller deletes the
 * key (R2 may have stored the object before the Worker saw the error).
 */
export async function putCounted(
  files: R2Bucket,
  key: string,
  upload: { head: Uint8Array; rest: ReadableStream<Uint8Array> | null; length: number; contentType: string },
): Promise<void> {
  const { readable, writable } = new FixedLengthStream(upload.length);
  const stop = new AbortController();
  let feedError: unknown = null;
  const feed = (async () => {
    try {
      const writer = writable.getWriter();
      if (upload.head.byteLength > 0) await writer.write(upload.head);
      writer.releaseLock();
      if (upload.rest === null) await writable.close();
      else await upload.rest.pipeTo(writable, { signal: stop.signal });
    } catch (e) {
      feedError = e;
    }
  })();
  let putError: unknown = null;
  try {
    await files.put(key, readable, { httpMetadata: { contentType: upload.contentType } });
  } catch (e) {
    putError = e;
    // Unblock the feed: a put that failed without reading leaves the head's write pending, and one that
    // failed mid-way leaves the pipe running.
    if (!readable.locked) await readable.cancel(e).catch(() => {});
    stop.abort(e);
  }
  await feed;
  if (putError === null && feedError === null) return;
  if (isLengthError(putError) || isLengthError(feedError)) throw new BodyLengthError();
  throw putError ?? feedError;
}
