# Cold start (Node v26.13.0, 25 fresh processes per bundle; import includes reading the file)

| Bundle | import (module eval) p50 ms | max ms | first parse p50 ms | max ms | second parse p50 ms |
|---|---|---|---|---|---|
| ast-only | 1.05 | 1.17 | 0.000 | 0.000 | 0.000 |
| hand | 1.10 | 1.29 | 1.288 | 1.596 | 0.255 |
| peggy | 1.39 | 1.74 | 2.095 | 2.549 | 0.339 |
| chevrotain | 25.34 | 28.02 | 2.246 | 2.653 | 0.333 |
| chevrotain-skipvalidations | 20.25 | 23.52 | 2.354 | 2.715 | 0.384 |
