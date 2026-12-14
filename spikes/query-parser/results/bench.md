# Parse time (Node v26.13.0, 3 processes × 100,000 timed parses per input after 20,000 warm-up; median round shown)

| Parser | Input | p50 µs | p99 µs | p99.9 µs | max µs |
|---|---|---|---|---|---|
| hand | spec example (95 chars) | 5.3 | 11.9 | 80.6 | 472 |
| hand | ~300-char query | 16.2 | 34.8 | 110.3 | 1489 |
| hand | each prefix of the 300-char query | 10.0 | 26.2 | 111.7 | 1160 |
| peggy | spec example (95 chars) | 8.8 | 21.6 | 102.1 | 228 |
| peggy | ~300-char query | 26.0 | 65.5 | 148.6 | 1302 |
| peggy | each prefix of the 300-char query | 16.5 | 50.1 | 148.5 | 1411 |
| chevrotain | spec example (95 chars) | 6.0 | 13.7 | 97.5 | 1196 |
| chevrotain | ~300-char query | 17.2 | 41.4 | 146.3 | 1162 |
| chevrotain | each prefix of the 300-char query | 19.0 | 54.5 | 167.7 | 952 |
