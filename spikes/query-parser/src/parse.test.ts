// The Task 3.1 test list, run against all three prototypes (node --test).
import { test } from "node:test";
import assert from "node:assert/strict";
import type { ParseResult } from "./ast.ts";
import { ERR, LONG_QUERY, OK } from "./cases.ts";
import { parseQuery as hand } from "./hand/parse.ts";
import { parseQuery as peggy } from "./peggy/parse.ts";
import { parseQuery as chevrotain } from "./chevrotain/parse.ts";
import { parseQuery as chevrotainSkip } from "./chevrotain/parse-skipvalidations.ts";

const PARSERS: Record<string, (s: string) => ParseResult> = { hand, peggy, chevrotain, "chevrotain-skipvalidations": chevrotainSkip };

for (const [name, parse] of Object.entries(PARSERS)) {
  for (const [label, input, ast] of OK) {
    test(`${name}: ${label}`, () => {
      assert.deepEqual(parse(input), { ok: true, ast });
    });
  }
  for (const [label, input, offset] of ERR) {
    test(`${name}: error ${label}`, () => {
      const r = parse(input);
      assert.equal(r.ok, false, JSON.stringify(r));
      if (!r.ok) assert.equal(r.error.offset, offset, r.error.message);
    });
  }
}

test("the ~300-char query parses, and all three agree on it", () => {
  const results = Object.values(PARSERS).map((p) => p(LONG_QUERY));
  assert.equal(results[0]!.ok, true, JSON.stringify(results[0]));
  assert.deepEqual(results[1], results[0]);
  assert.deepEqual(results[2], results[0]);
  assert.deepEqual(results[3], results[0]);
});
