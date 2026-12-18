// JSON written straight into UTF-8 bytes (Task 2.11), for the snapshot page: each row is serialised once, into the
// page's one buffer, with no per-row object, JSON string or byte copy, and no joined page string. The output is
// byte for byte what `TextEncoder.encode(JSON.stringify(x))` gives: ASCII strings with nothing to escape and safe
// integers are written here, anything else goes through `JSON.stringify` (and `encodeInto` for a non-ASCII string).
//
// One writer per isolate is enough: a page is built synchronously, start to finish (`start` ... `output`).

const QUOTE = 0x22;
const encoder = new TextEncoder();

/** The buffer a writer starts with, and the most it keeps between pages (a page over it gives its growth back). */
const INITIAL_BYTES = 256 * 1024;
const KEEP_MAX_BYTES = 1024 * 1024;

export class JsonBytes {
  #buf = new Uint8Array(INITIAL_BYTES);
  /** Bytes written so far; also where the next byte goes. Setting it back drops what was written after. */
  pos = 0;

  /** Starts a new output, dropping anything written before. */
  start(): void {
    this.pos = 0;
  }

  /**
   * The output, as a view of the writer's buffer, not a copy: valid only until the next write. Hand it straight to
   * something that copies it (`new Response(bytes)` copies its body at once; test/snapshot-golden.test.ts pins
   * that). A copy here would add a ~180 kB buffer outside the JavaScript heap on every snapshot page, and V8 answers
   * that external memory with full collections: Task 2.11 measured 5 to 8 pages in 1,000 at 9-10 ms with the copy,
   * 1 to 2 at 7 ms without.
   */
  output(): Uint8Array {
    const out = this.#buf.subarray(0, this.pos);
    if (this.#buf.byteLength > KEEP_MAX_BYTES) this.#buf = new Uint8Array(INITIAL_BYTES);
    this.pos = 0;
    return out;
  }

  /** Room for `n` more bytes. */
  #reserve(n: number): Uint8Array {
    const need = this.pos + n;
    if (need > this.#buf.byteLength) {
      const grown = new Uint8Array(Math.max(need, this.#buf.byteLength * 2));
      grown.set(this.#buf.subarray(0, this.pos));
      this.#buf = grown;
    }
    return this.#buf;
  }

  /** Text known to be ASCII (keys, punctuation, numbers), written as is: no escaping. */
  ascii(s: string): void {
    const n = s.length;
    const buf = this.#reserve(n);
    let p = this.pos;
    for (let i = 0; i < n; i++) buf[p++] = s.charCodeAt(i);
    this.pos = p;
  }

  /** `JSON.stringify(v)` of a string, a number, a boolean or null (an SQLite value, or a boolean field). */
  value(v: unknown): void {
    if (typeof v === "string") this.#string(v);
    else if (v === null) this.ascii("null");
    else if (typeof v === "number" && Number.isSafeInteger(v)) this.#integer(v);
    else this.#text(JSON.stringify(v));
  }

  /** A JSON string: ASCII that needs no escape is copied here; anything else is JSON.stringify's. */
  #string(s: string): void {
    const n = s.length;
    const buf = this.#reserve(n + 2);
    let p = this.pos;
    buf[p++] = QUOTE;
    for (let i = 0; i < n; i++) {
      const c = s.charCodeAt(i);
      // Control characters, `"`, `\`, DEL and everything past ASCII: escaped or multi-byte.
      if (c < 0x20 || c > 0x7e || c === QUOTE || c === 0x5c) {
        this.#text(JSON.stringify(s));
        return;
      }
      buf[p++] = c;
    }
    buf[p++] = QUOTE;
    this.pos = p;
  }

  /** A safe integer's digits (`-0` is "0", as in JSON). */
  #integer(v: number): void {
    const buf = this.#reserve(17);
    let p = this.pos;
    if (v < 0) {
      buf[p++] = 0x2d;
      v = -v;
    }
    let digits = 1;
    for (let t = v; t >= 10; t = (t - (t % 10)) / 10) digits++;
    p += digits;
    this.pos = p;
    for (let i = p - 1; i >= p - digits; i--) {
      const d = v % 10;
      buf[i] = 0x30 + d;
      v = (v - d) / 10;
    }
  }

  /** Any text, UTF-8 encoded. */
  #text(s: string): void {
    const buf = this.#reserve(s.length * 3);
    this.pos += encoder.encodeInto(s, buf.subarray(this.pos)).written;
  }
}
