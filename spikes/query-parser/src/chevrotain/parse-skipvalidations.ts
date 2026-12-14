// Variant of parse.ts with skipValidations (parser and lexer): a production build would ship this.
// Option 2: Chevrotain (EmbeddedActionsParser, no build step). Same language as
// src/hand/parse.ts. Token-based: a lexer first, then an LL(k) parser.
import { EmbeddedActionsParser, Lexer, createToken, type IToken, type TokenType } from "chevrotain";
import {
  QueryError, fieldOf, mkAnd, mkField, mkOr, mkRoot, unescapeQuoted,
  type Field, type ParseResult, type QueryNode,
} from "../ast.ts";

const WS = createToken({ name: "WS", pattern: /[ \t\n\r]+/, group: Lexer.SKIPPED });
const Word = createToken({ name: "Word", pattern: /[^ \t\n\r(),"\-][^ \t\n\r(),"]*/ });
// A known field name glued to its colon; "foo:" stays a Word.
const FieldColon = createToken({
  name: "FieldColon",
  pattern: /(?:project|assignee|state|label|priority|created|updated|reporter):/i,
});
const Or = createToken({ name: "Or", pattern: /or/i, longer_alt: Word });
const And = createToken({ name: "And", pattern: /and/i, longer_alt: Word });
const Quoted = createToken({ name: "Quoted", pattern: /"(?:[^"\\]|\\.)*"/ });
const Unterminated = createToken({ name: "Unterminated", pattern: /"(?:[^"\\]|\\.)*/ });
const LParen = createToken({ name: "LParen", pattern: /\(/ });
const RParen = createToken({ name: "RParen", pattern: /\)/ });
const Comma = createToken({ name: "Comma", pattern: /,/ });
const Minus = createToken({ name: "Minus", pattern: /-/ });

const tokens: TokenType[] = [WS, FieldColon, Or, And, Quoted, Unterminated, LParen, RParen, Comma, Minus, Word];
const lexer = new Lexer(tokens, { positionTracking: "onlyOffset", ensureOptimizations: false, skipValidations: true });

type Item = { word: string; quoted: boolean; offset: number };

class QueryParser extends EmbeddedActionsParser {
  constructor() {
    super(tokens, { maxLookahead: 2, skipValidations: true });
    this.performSelfAnalysis();
  }

  query = this.RULE("query", (): QueryNode => {
    const node = this.OPTION(() => this.SUBRULE(this.orExpr));
    return this.ACTION(() => mkRoot(node ?? null));
  });

  orExpr = this.RULE("orExpr", (): QueryNode => {
    const children: QueryNode[] = [this.SUBRULE(this.andExpr)];
    this.MANY(() => {
      this.CONSUME(Or);
      children.push(this.SUBRULE2(this.andExpr));
    });
    return this.ACTION(() => mkOr(children));
  });

  andExpr = this.RULE("andExpr", (): QueryNode => {
    const children: QueryNode[] = [this.SUBRULE(this.unary)];
    this.MANY(() => {
      this.MANY2(() => this.CONSUME(Comma));
      this.OPTION(() => {
        this.CONSUME(And);
        this.MANY3(() => this.CONSUME2(Comma));
      });
      children.push(this.SUBRULE2(this.unary));
    });
    return this.ACTION(() => mkAnd(children));
  });

  unary = this.RULE("unary", (): QueryNode =>
    this.OR([
      {
        ALT: () => {
          this.CONSUME(Minus);
          const child = this.SUBRULE(this.unary);
          return { kind: "not", child } as QueryNode;
        },
      },
      { ALT: () => this.SUBRULE(this.primary) },
    ]),
  );

  primary = this.RULE("primary", (): QueryNode =>
    this.OR([
      {
        ALT: () => {
          this.CONSUME(LParen);
          const node = this.SUBRULE(this.orExpr);
          this.CONSUME(RParen);
          return node;
        },
      },
      { ALT: () => this.SUBRULE(this.field) },
      { ALT: () => ({ kind: "text", terms: [this.SUBRULE(this.quoted).word] }) as QueryNode },
      { ALT: () => ({ kind: "text", terms: [this.CONSUME(Word).image] }) as QueryNode },
    ]),
  );

  field = this.RULE("field", (): QueryNode => {
    const name = this.CONSUME(FieldColon);
    const neg = this.OPTION(() => this.CONSUME(Minus));
    const items: Item[] = [this.SUBRULE(this.value)];
    this.MANY(() => {
      this.CONSUME(Comma);
      items.push(this.SUBRULE2(this.value));
    });
    return this.ACTION(() => mkField(fieldOf(name.image.slice(0, -1)) as Field, items, neg !== undefined));
  });

  value = this.RULE("value", (): Item =>
    this.OR([
      { ALT: () => this.SUBRULE(this.quoted) },
      {
        ALT: () => {
          const w = this.CONSUME(Word);
          return { word: w.image, quoted: false, offset: w.startOffset };
        },
      },
    ]),
  );

  quoted = this.RULE("quoted", (): Item =>
    this.OR([
      {
        ALT: () => {
          const q = this.CONSUME(Quoted);
          return this.ACTION(() => ({ word: unescapeQuoted(q.image.slice(1, -1)), quoted: true, offset: q.startOffset }));
        },
      },
      {
        ALT: () => {
          const q = this.CONSUME(Unterminated);
          return this.ACTION(() => {
            throw new QueryError("unterminated quote", q.startOffset);
          });
        },
      },
    ]),
  );
}

// Built once at module load: performSelfAnalysis is the cold-start cost.
const parser = new QueryParser();

export function parseQuery(input: string): ParseResult {
  const lexed = lexer.tokenize(input);
  if (lexed.errors.length > 0) {
    const e = lexed.errors[0]!;
    return { ok: false, error: { message: e.message, offset: e.offset } };
  }
  parser.input = lexed.tokens;
  try {
    const ast = parser.query();
    const err = parser.errors[0];
    if (err) {
      const tok: IToken = err.token;
      const offset = Number.isNaN(tok.startOffset) || tok.startOffset < 0 ? input.length : tok.startOffset;
      return { ok: false, error: { message: err.message, offset } };
    }
    return { ok: true, ast };
  } catch (e) {
    if (e instanceof QueryError) return { ok: false, error: { message: e.message, offset: e.offset } };
    throw e;
  }
}
