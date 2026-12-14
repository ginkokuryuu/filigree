# Bundle size (esbuild 0.28.2, --bundle --minify, ESM, es2022)

| Bundle | Minified bytes | Gzip bytes | Brotli bytes | eval / new Function |
|---|---|---|---|---|
| hand | 4,828 | 1,822 | 1,637 | none |
| peggy | 11,827 | 4,383 | 3,932 | none |
| chevrotain | 113,408 | 31,195 | 27,132 | none |
| chevrotain-skipvalidations | 113,446 | 31,202 | 27,128 | none |
| ast-only (baseline) | 2,028 | 980 | 856 | none |
| lezer highlighter (3.7) | 50,412 | 16,610 | 14,970 | none |
| lezer-tables (3.7, @lezer/* external: CodeMirror's @codemirror/language already depends on them) | 4,018 | 1,379 | 1,192 | none |
