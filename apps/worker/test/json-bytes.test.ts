import { describe, expect, it } from "vitest";
import { JsonBytes } from "../src/workspace/json-bytes";

const expected = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

function written(v: unknown): Uint8Array {
  const w = new JsonBytes();
  w.start();
  w.value(v);
  return w.output();
}

/** A small deterministic generator (mulberry32). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("JsonBytes", () => {
  it("writes each value exactly as JSON.stringify and UTF-8 do", () => {
    const values: unknown[] = [
      null,
      true,
      false,
      0,
      -0,
      1,
      -1,
      9,
      10,
      99,
      100,
      1_765_000_000_123,
      -1_765_000_000_123,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
      2 ** 60,
      1e21,
      1.5,
      -0.25,
      0.1 + 0.2,
      1e-7,
      123456.789,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "",
      "plain ascii, with spaces ~ and {braces} [brackets] / slash",
      'quote " and backslash \\',
      "tab\tnewline\nreturn\rbackspace\bformfeed\f",
      "nul \u0000 unit sep \u001f del \u007f",
      "é ñ — 日本語 😀 👩\u200d💻",
      "\u2028\u2029",
      "lone \ud800 high, lone \udfff low, pair 😀",
      "x".repeat(70_000),
      `${"y".repeat(5_000)}é`,
      new ArrayBuffer(4),
    ];
    for (const v of values) expect(written(v), JSON.stringify(v)).toEqual(expected(v));
  });

  it("matches JSON.stringify on random strings and integers", () => {
    const next = rng(7);
    const alphabet = ['"', "\\", "\n", "\u0000", "\u001f", "\u007f", "a", "Z", " ", "é", "日", "\ud83d", "\ude00", "😀", "~"];
    for (let n = 0; n < 2_000; n++) {
      let s = "";
      const length = Math.floor(next() * 40);
      for (let i = 0; i < length; i++) s += next() < 0.7 ? String.fromCharCode(0x20 + Math.floor(next() * 95)) : alphabet[Math.floor(next() * alphabet.length)];
      expect(written(s), JSON.stringify(s)).toEqual(expected(s));
      const int = Math.floor((next() - 0.5) * 2 * Number.MAX_SAFE_INTEGER);
      expect(written(int), String(int)).toEqual(expected(int));
    }
  });

  it("grows past its buffer, drops what was written after a reset position, and starts again after its output", () => {
    const w = new JsonBytes();
    w.start();
    w.ascii("[");
    const mark = w.pos;
    w.value("z".repeat(300_000));
    w.pos = mark;
    w.value("kept");
    w.ascii(",");
    w.value("ü".repeat(400_000));
    w.ascii("]");
    expect(w.output()).toEqual(expected(["kept", "ü".repeat(400_000)]));
    w.start();
    w.value(42);
    expect(w.output()).toEqual(expected(42));
  });
});
