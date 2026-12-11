run=s07r3 phases=m,m2,m3 take=all; CPU and wall time in ms (wrangler tail, integer ms)
| bucket | invocation | n (captured/sent) | CPU p50 | CPU p90 | CPU p99 | CPU max | CPU mean | wall p50 | wall p99 | outcomes | bytes/response (median, max) | items | client ms p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| snap:250 | Worker | 75/80 | 0 | 1 | 2 | 2 | 0.56 | 15 | 34 | ok:75 | 163374, 166997 | 250 | 95 |
| snap:250 | Durable Object | 58/80 | 1 | 3 | 5 | 5 | 1.76 | 2 | 5 | ok:58 | 163374, 166997 | 250 | 95 |
| snap:250 | worst invocation per request | 55/80 | 2 | 3 | 5 | 5 | 1.84 |  |  |  | 163374, 166997 | 250 | 95 |
| snap:500 | Worker | 117/120 | 0 | 1 | 2 | 2 | 0.45 | 17 | 30 | ok:117 | 327190, 331206 | 500 | 106 |
| snap:500 | Durable Object | 56/120 | 3 | 6 | 8 | 8 | 3.63 | 3 | 9 | ok:56 | 327190, 331206 | 500 | 106 |
| snap:500 | worst invocation per request | 56/120 | 3 | 6 | 8 | 8 | 3.63 |  |  |  | 327190, 331206 | 500 | 106 |
| snap:1000 | Worker | 76/80 | 0 | 1 | 2 | 2 | 0.47 | 20 | 33 | ok:76 | 652766, 658416 | 1000 | 157 |
| snap:1000 | Durable Object | 57/80 | 6 | 12 | 18 | 18 | 6.72 | 6 | 20 | ok:57 | 652766, 658416 | 1000 | 157 |
| snap:1000 | worst invocation per request | 55/80 | 6 | 12 | 18 | 18 | 6.76 |  |  |  | 652766, 658416 | 1000 | 157 |
| snap:2000 | Worker | 75/80 | 1 | 1 | 3 | 3 | 0.57 | 25 | 53 | ok:75 | 1308260, 1310021 | 2000 | 220 |
| snap:2000 | Durable Object | 57/80 | 12 | 18 | 28 | 28 | 12.93 | 22 | 40 | ok:57 | 1308260, 1310021 | 2000 | 220 |
| snap:2000 | worst invocation per request | 54/80 | 12 | 17 | 28 | 28 | 12.74 |  |  |  | 1308260, 1310021 | 2000 | 220 |
| snaprpc:250 | Worker | 78/80 | 1 | 2 | 4 | 4 | 1.40 | 19 | 106 | ok:78 | 163374, 166997 | 250 | 102 |
| snaprpc:250 | Durable Object | 54/80 | 1 | 2 | 5 | 5 | 1.28 | 13 | 93 | ok:54 | 163374, 166997 | 250 | 102 |
| snaprpc:250 | worst invocation per request | 54/80 | 1 | 3 | 5 | 5 | 1.74 |  |  |  | 163374, 166997 | 250 | 102 |
| snaprpc:500 | Worker | 74/80 | 2 | 4 | 9 | 9 | 2.41 | 24 | 139 | ok:74 | 327135, 330944 | 500 | 109 |
| snaprpc:500 | Durable Object | 53/80 | 3 | 5 | 10 | 10 | 3.21 | 18 | 143 | ok:53 | 327135, 330944 | 500 | 109 |
| snaprpc:500 | worst invocation per request | 50/80 | 3 | 5 | 10 | 10 | 3.52 |  |  |  | 327135, 330944 | 500 | 109 |
| snaprpc:1000 | Worker | 72/80 | 5 | 10 | 14 | 14 | 5.60 | 37 | 233 | ok:72 | 652766, 658416 | 1000 | 137 |
| snaprpc:1000 | Durable Object | 55/80 | 6 | 11 | 18 | 18 | 6.69 | 31 | 218 | ok:55 | 652766, 658416 | 1000 | 137 |
| snaprpc:1000 | worst invocation per request | 50/80 | 7 | 13 | 18 | 18 | 8.10 |  |  |  | 652766, 658416 | 1000 | 137 |
| snaprpc:2000 | Worker | 119/120 | 5 | 10 | 20 | 24 | 6.57 | 54 | 229 | ok:119 | 1308332, 1310021 | 2000 | 271 |
| snaprpc:2000 | Durable Object | 72/120 | 11 | 19 | 30 | 30 | 12.61 | 43 | 220 | ok:72 | 1308332, 1310021 | 2000 | 271 |
| snaprpc:2000 | worst invocation per request | 72/120 | 11 | 20 | 30 | 30 | 12.85 |  |  |  | 1308332, 1310021 | 2000 | 271 |
| catchup-ins:250 | Durable Object | 55/80 | 2 | 3 | 7 | 7 | 2.15 | 2 | 8 | ok:55 | 231934, 234156 | 250 | 71 |
| catchup-ins:500 | Durable Object | 80/120 | 3 | 5 | 11 | 11 | 3.64 | 4 | 13 | ok:80 | 463490, 466424 | 500 | 92 |
| catchup-ins:1000 | Durable Object | 75/120 | 6 | 11 | 16 | 16 | 7.23 | 8 | 19 | ok:75 | 926677, 930043 | 1000 | 138 |
| catchup-ins:2000 | Durable Object | 58/80 | 13 | 20 | 29 | 29 | 14.41 | 16 | 32 | ok:58 | 1852622, 1854524 | 2000 | 261 |
| catchup-upd:250 | Durable Object | 60/80 | 1 | 2 | 4 | 4 | 1.35 | 1 | 5 | ok:60 | 79512, 80025 | 250 | 44 |
| catchup-upd:500 | Durable Object | 66/120 | 2 | 3 | 5 | 5 | 2.18 | 2 | 6 | ok:66 | 158930, 159442 | 500 | 48 |
| catchup-upd:1000 | Durable Object | 73/120 | 4 | 6 | 13 | 13 | 4.40 | 5 | 14 | ok:73 | 317829, 318339 | 1000 | 57 |
| catchup-upd:2000 | Durable Object | 50/80 | 7 | 10 | 17 | 17 | 7.72 | 8 | 20 | ok:50 | 635682, 635980 | 2000 | 75 |
| snap-sparse8:250 | Worker | 80/80 | 1 | 2 | 5 | 5 | 1.11 | 18 | 230 | ok:80 | 164253, 164728 | 250 | 211 |
| snap-sparse8:250 | Durable Object | 50/80 | 4 | 6 | 8 | 8 | 3.96 | 4 | 9 | ok:50 | 164253, 164728 | 250 | 211 |
| snap-sparse8:250 | worst invocation per request | 50/80 | 4 | 6 | 8 | 8 | 4.00 |  |  |  | 164253, 164728 | 250 | 211 |
| snap-naive:500 | Worker | 74/80 | 1 | 1 | 2 | 2 | 0.66 | 20 | 45 | ok:74 | 327135, 330944 | 500 | 144 |
| snap-naive:500 | Durable Object | 58/80 | 7 | 13 | 27 | 27 | 7.64 | 7 | 28 | ok:58 | 327135, 330944 | 500 | 144 |
| snap-naive:500 | worst invocation per request | 55/80 | 7 | 13 | 27 | 27 | 7.71 |  |  |  | 327135, 330944 | 500 | 144 |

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
