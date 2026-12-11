run=s07r3 phases=m,m2,m3 take=50; CPU and wall time in ms (wrangler tail, integer ms)
| bucket | invocation | n (captured/sent) | CPU p50 | CPU p90 | CPU p99 | CPU max | CPU mean | wall p50 | wall p99 | outcomes | bytes/response (median, max) | items | client ms p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| snap:250 | Worker | 48/50 | 0 | 2 | 2 | 2 | 0.58 | 15 | 34 | ok:48 | 163520, 166997 | 250 | 108 |
| snap:250 | Durable Object | 50/50 | 1 | 3 | 5 | 5 | 1.84 | 2 | 5 | ok:50 | 163520, 166997 | 250 | 108 |
| snap:250 | worst invocation per request | 48/50 | 2 | 3 | 5 | 5 | 1.92 |  |  |  | 163520, 166997 | 250 | 108 |
| snap:500 | Worker | 50/50 | 0 | 1 | 2 | 2 | 0.44 | 17 | 30 | ok:50 | 326244, 330510 | 500 | 105 |
| snap:500 | Durable Object | 50/50 | 3 | 6 | 8 | 8 | 3.54 | 3 | 9 | ok:50 | 326244, 330510 | 500 | 105 |
| snap:500 | worst invocation per request | 50/50 | 3 | 6 | 8 | 8 | 3.54 |  |  |  | 326244, 330510 | 500 | 105 |
| snap:1000 | Worker | 49/50 | 0 | 1 | 2 | 2 | 0.45 | 19 | 33 | ok:49 | 653378, 658416 | 1000 | 162 |
| snap:1000 | Durable Object | 50/50 | 6 | 10 | 18 | 18 | 6.62 | 6 | 20 | ok:50 | 653378, 658416 | 1000 | 162 |
| snap:1000 | worst invocation per request | 49/50 | 6 | 12 | 18 | 18 | 6.63 |  |  |  | 653378, 658416 | 1000 | 162 |
| snap:2000 | Worker | 48/50 | 0 | 1 | 3 | 3 | 0.54 | 25 | 53 | ok:48 | 1308260, 1310021 | 2000 | 240 |
| snap:2000 | Durable Object | 50/50 | 12 | 17 | 25 | 25 | 12.80 | 22 | 40 | ok:50 | 1308260, 1310021 | 2000 | 240 |
| snap:2000 | worst invocation per request | 48/50 | 12 | 17 | 25 | 25 | 12.58 |  |  |  | 1308260, 1310021 | 2000 | 240 |
| snaprpc:250 | Worker | 50/50 | 1 | 2 | 3 | 3 | 1.42 | 19 | 106 | ok:50 | 163374, 166997 | 250 | 96 |
| snaprpc:250 | Durable Object | 50/50 | 1 | 2 | 5 | 5 | 1.28 | 13 | 93 | ok:50 | 163374, 166997 | 250 | 96 |
| snaprpc:250 | worst invocation per request | 50/50 | 1 | 3 | 5 | 5 | 1.70 |  |  |  | 163374, 166997 | 250 | 96 |
| snaprpc:500 | Worker | 48/50 | 2 | 4 | 9 | 9 | 2.46 | 24 | 139 | ok:48 | 327386, 330944 | 500 | 109 |
| snaprpc:500 | Durable Object | 50/50 | 3 | 5 | 10 | 10 | 3.12 | 18 | 143 | ok:50 | 327386, 330944 | 500 | 109 |
| snaprpc:500 | worst invocation per request | 48/50 | 3 | 7 | 10 | 10 | 3.54 |  |  |  | 327386, 330944 | 500 | 109 |
| snaprpc:1000 | Worker | 47/50 | 5 | 12 | 14 | 14 | 6.06 | 39 | 226 | ok:47 | 653323, 658416 | 1000 | 157 |
| snaprpc:1000 | Durable Object | 50/50 | 5 | 11 | 18 | 18 | 6.76 | 31 | 218 | ok:50 | 653323, 658416 | 1000 | 157 |
| snaprpc:1000 | worst invocation per request | 47/50 | 7 | 13 | 18 | 18 | 8.19 |  |  |  | 653323, 658416 | 1000 | 157 |
| snaprpc:2000 | Worker | 50/50 | 5 | 13 | 24 | 24 | 7.18 | 52 | 229 | ok:50 | 1308260, 1310021 | 2000 | 271 |
| snaprpc:2000 | Durable Object | 50/50 | 11 | 20 | 30 | 30 | 12.64 | 42 | 216 | ok:50 | 1308260, 1310021 | 2000 | 271 |
| snaprpc:2000 | worst invocation per request | 50/50 | 11 | 20 | 30 | 30 | 12.98 |  |  |  | 1308260, 1310021 | 2000 | 271 |
| catchup-ins:250 | Durable Object | 50/50 | 2 | 3 | 7 | 7 | 2.12 | 2 | 8 | ok:50 | 232018, 233837 | 250 | 71 |
| catchup-ins:500 | Durable Object | 50/50 | 3 | 5 | 7 | 7 | 3.56 | 4 | 8 | ok:50 | 463658, 466418 | 500 | 96 |
| catchup-ins:1000 | Durable Object | 50/50 | 6 | 10 | 14 | 14 | 7.16 | 8 | 17 | ok:50 | 926699, 929239 | 1000 | 146 |
| catchup-ins:2000 | Durable Object | 50/50 | 13 | 17 | 29 | 29 | 14.38 | 16 | 32 | ok:50 | 1852497, 1854375 | 2000 | 273 |
| catchup-upd:250 | Durable Object | 50/50 | 1 | 2 | 4 | 4 | 1.32 | 1 | 5 | ok:50 | 79500, 79831 | 250 | 42 |
| catchup-upd:500 | Durable Object | 50/50 | 2 | 3 | 5 | 5 | 2.16 | 2 | 6 | ok:50 | 158899, 159412 | 500 | 48 |
| catchup-upd:1000 | Durable Object | 50/50 | 4 | 6 | 13 | 13 | 4.52 | 5 | 14 | ok:50 | 317827, 318339 | 1000 | 57 |
| catchup-upd:2000 | Durable Object | 50/50 | 7 | 10 | 17 | 17 | 7.72 | 8 | 20 | ok:50 | 635682, 635980 | 2000 | 76 |
| snap-sparse8:250 | Worker | 50/50 | 1 | 2 | 5 | 5 | 1.14 | 19 | 230 | ok:50 | 163930, 164728 | 250 | 234 |
| snap-sparse8:250 | Durable Object | 50/50 | 4 | 6 | 8 | 8 | 3.96 | 4 | 9 | ok:50 | 163930, 164728 | 250 | 234 |
| snap-sparse8:250 | worst invocation per request | 50/50 | 4 | 6 | 8 | 8 | 4.00 |  |  |  | 163930, 164728 | 250 | 234 |
| snap-naive:500 | Worker | 48/50 | 1 | 1 | 2 | 2 | 0.56 | 20 | 45 | ok:48 | 327655, 330944 | 500 | 144 |
| snap-naive:500 | Durable Object | 50/50 | 7 | 13 | 27 | 27 | 7.88 | 7 | 28 | ok:50 | 327655, 330944 | 500 | 144 |
| snap-naive:500 | worst invocation per request | 48/50 | 7 | 13 | 27 | 27 | 7.94 |  |  |  | 327655, 330944 | 500 | 144 |

Round 0 (first request of each bucket in this run; [] = its Durable Object trace item never arrived):
  snap:250: [{"role":"do","cpuTime":3,"wallTime":4},{"role":"worker","cpuTime":0,"wallTime":18}]
  snap:500: [{"role":"do","cpuTime":6,"wallTime":7},{"role":"worker","cpuTime":0,"wallTime":16}]
  snap:1000: [{"role":"do","cpuTime":18,"wallTime":20},{"role":"worker","cpuTime":0,"wallTime":31}]
  snap:2000: [{"role":"do","cpuTime":15,"wallTime":22},{"role":"worker","cpuTime":1,"wallTime":26}]
  snaprpc:250: [{"role":"worker","cpuTime":1,"wallTime":18},{"role":"do","cpuTime":1,"wallTime":13}]
  snaprpc:500: [{"role":"worker","cpuTime":1,"wallTime":17},{"role":"do","cpuTime":2,"wallTime":14}]
  snaprpc:1000: [{"role":"worker","cpuTime":5,"wallTime":34},{"role":"do","cpuTime":6,"wallTime":25}]
  snaprpc:2000: [{"role":"do","cpuTime":13,"wallTime":43},{"role":"worker","cpuTime":5,"wallTime":49}]
  catchup-ins:250: [{"role":"do","cpuTime":2,"wallTime":3}]
  catchup-ins:500: [{"role":"do","cpuTime":4,"wallTime":4}]
  catchup-ins:1000: [{"role":"do","cpuTime":12,"wallTime":15}]
  catchup-ins:2000: [{"role":"do","cpuTime":15,"wallTime":18}]
  catchup-upd:250: [{"role":"do","cpuTime":3,"wallTime":3}]
  catchup-upd:500: []
  catchup-upd:1000: []
  catchup-upd:2000: []
  snap-sparse8:250: [{"role":"do","cpuTime":3,"wallTime":4},{"role":"worker","cpuTime":2,"wallTime":200}]
  snap-naive:500: [{"role":"worker","cpuTime":2,"wallTime":39}]

sent 1680; without a Durable Object trace item: 593
  snap:250: sent 80, with DO trace 58
  snap:500: sent 120, with DO trace 56
  snap:1000: sent 80, with DO trace 57
  snap:2000: sent 80, with DO trace 57
  snaprpc:250: sent 80, with DO trace 54
  snaprpc:500: sent 80, with DO trace 53
  snaprpc:1000: sent 80, with DO trace 55
  snaprpc:2000: sent 120, with DO trace 72
  catchup-ins:250: sent 80, with DO trace 55
  catchup-ins:500: sent 120, with DO trace 80
  catchup-ins:1000: sent 120, with DO trace 75
  catchup-ins:2000: sent 80, with DO trace 58
  catchup-upd:250: sent 80, with DO trace 60
  catchup-upd:500: sent 120, with DO trace 66
  catchup-upd:1000: sent 120, with DO trace 73
  catchup-upd:2000: sent 80, with DO trace 50
  snap-sparse8:250: sent 80, with DO trace 50
  snap-naive:500: sent 80, with DO trace 58
non-200 responses: 0

bias check (median ms, with DO trace vs without; n in brackets):
  snap:250 (Worker wall time): 15 [55] vs 13 [20]
  snap:500 (Worker wall time): 17 [56] vs 17 [61]
  snap:1000 (Worker wall time): 19 [55] vs 21 [21]
  snap:2000 (Worker wall time): 25 [54] vs 26 [21]
  snaprpc:250 (Worker wall time): 19 [54] vs 17 [24]
  snaprpc:500 (Worker wall time): 24 [50] vs 22 [24]
  snaprpc:1000 (Worker wall time): 39 [50] vs 34 [22]
  snaprpc:2000 (Worker wall time): 53 [72] vs 56 [47]
  catchup-ins:250 (client round trip): 73 [55] vs 64 [25]
  catchup-ins:500 (client round trip): 94 [80] vs 88 [40]
  catchup-ins:1000 (client round trip): 137 [75] vs 141 [45]
  catchup-ins:2000 (client round trip): 273 [58] vs 243 [22]
  catchup-upd:250 (client round trip): 43 [60] vs 45 [20]
  catchup-upd:500 (client round trip): 48 [66] vs 48 [54]
  catchup-upd:1000 (client round trip): 57 [73] vs 55 [47]
  catchup-upd:2000 (client round trip): 76 [50] vs 74 [30]
  snap-sparse8:250 (Worker wall time): 19 [50] vs 16 [30]
  snap-naive:500 (Worker wall time): 20 [55] vs 18 [19]
