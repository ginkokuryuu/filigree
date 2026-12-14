// Option 1: Peggy. Compiled to src/peggy/grammar.js at build time (scripts/build.ts),
// never with peg.generate at runtime. Same language as src/hand/parse.ts.
{{
import { fieldOf, mkAnd, mkField, mkOr, mkRoot, unescapeQuoted } from "../ast.ts";
}}

Query
  = _ node:Or? _ !. { return mkRoot(node); }

Or
  = first:And rest:(_ OrKw _ @And)* { return mkOr([first, ...rest]); }

And
  = first:Unary rest:(Sep (AndKw Sep)? @Unary)* { return mkAnd([first, ...rest]); }

Unary
  = "-" _ child:Unary { return { kind: "not", child }; }
  / Primary

Primary
  = "(" _ node:Or _ ")" { return node; }
  / Field
  / q:Quoted { return { kind: "text", terms: [q] }; }
  / !Keyword w:Word { return { kind: "text", terms: [w] }; }

Field
  = name:FieldName ":" _ neg:("-" _)?
    first:(Value / "" { error(`expected a value after ${name}:`); })
    rest:(_ "," _ @(Value / "" { error('expected a value after ","'); }))*
    { return mkField(name, [first, ...rest], neg !== null); }

FieldName "field name"
  = n:$[a-zA-Z]+ &{ return fieldOf(n) !== null; } { return fieldOf(n); }

Value "value"
  = q:Quoted { return { word: q, quoted: true, offset: location().start.offset }; }
  / !Keyword w:Word { return { word: w, quoted: false, offset: location().start.offset }; }

Quoted "quoted text"
  = open:('"' { return location(); }) chars:$(("\\" .) / [^"\\])* close:'"'?
    { if (close === null) error("unterminated quote", open); return unescapeQuoted(chars); }

Word "word"
  = $([^ \t\n\r(),"\-] [^ \t\n\r(),"]*)

Keyword = OrKw / AndKw
OrKw "or" = "or"i ![^ \t\n\r()"]
AndKw "and" = "and"i ![^ \t\n\r()"]

Sep "space" = [ \t\n\r,]*
_ "space" = [ \t\n\r]*
