/// <reference types="node" />
import { readFileSync } from "node:fs";
import { buildParserFile } from "@lezer/generator";
import type { Tree } from "@lezer/common";
import { describe, expect, it } from "vitest";
import { PARITY_CASES } from "../../test/parity-cases";
import type { QueryNode } from "../ast";
import { parseQuery } from "../parse";
import { parser } from "./parser";

/** Every node name in the tree, in document order. */
function names(tree: Tree): string[] {
  const out: string[] = [];
  tree.iterate({ enter: (n) => void out.push(n.type.isError ? "⚠" : n.name) });
  return out;
}

const hasError = (tree: Tree): boolean => names(tree).includes("⚠");
const count = (tree: Tree, name: string): number => names(tree).filter((n) => n === name).length;

function astFields(ast: QueryNode): number {
  switch (ast.kind) {
    case "and":
    case "or":
      return ast.children.reduce((n, c) => n + astFields(c), 0);
    case "not":
      return astFields(ast.child);
    case "field":
      return 1;
    case "text":
      return 0;
  }
}

describe("the Lezer grammar", () => {
  it("every parity-case query parses without Lezer error nodes", () => {
    const failures = PARITY_CASES.map((c) => c.query).filter((q) => hasError(parser.parse(q)));
    expect(failures).toEqual([]);
  });

  it("every parity-case query has as many Lezer Field nodes as parseQuery finds fields", () => {
    for (const { query } of PARITY_CASES) {
      const parsed = parseQuery(query);
      if (!parsed.ok) throw new Error(`parity case does not parse: ${query}`);
      expect(count(parser.parse(query), "Field"), query).toBe(astFields(parsed.ast));
    }
  });

  it("matches field names and keywords in any case, as the parser does", () => {
    expect(names(parser.parse("State:Open"))).toEqual(["Query", "Field", "FieldColon", "Value", "Word"]);
    expect(names(parser.parse("a OR b aNd c"))).toEqual(["Query", "Text", "Word", "OrKw", "Text", "Word", "AndKw", "Text", "Word"]);
    expect(names(parser.parse("assignee: ME, Empty"))).toEqual(["Query", "Field", "FieldColon", "Value", "Me", ",", "Value", "Empty"]);
    // Whole words only: `order` and `stateful:` are words.
    expect(count(parser.parse("order stateful: x"), "Field")).toBe(0);
    expect(count(parser.parse("order"), "OrKw")).toBe(0);
  });

  it("keeps going through half-typed input", () => {
    // The parser stops at the first error; the highlighter still sees the field after it.
    const tree = parser.parse('assignee: label: -bug, "In Pro');
    expect(hasError(tree)).toBe(true);
    expect(count(tree, "Field")).toBe(2);
    expect(count(tree, "FieldColon")).toBe(2);
  });

  it("the committed parser is generated from query.grammar", () => {
    const grammar = readFileSync(new URL("./query.grammar", import.meta.url), "utf8");
    const built = buildParserFile(grammar, { typeScript: true, fileName: "src/lezer/query.grammar" });
    expect(readFileSync(new URL("./parser.ts", import.meta.url), "utf8")).toBe(built.parser);
    expect(readFileSync(new URL("./parser.terms.ts", import.meta.url), "utf8")).toBe(built.terms);
  });
});
