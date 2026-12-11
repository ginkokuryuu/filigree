run=s07r3 phases=x take=all; CPU and wall time in ms (wrangler tail, integer ms)
| bucket | invocation | n (captured/sent) | CPU p50 | CPU p90 | CPU p99 | CPU max | CPU mean | wall p50 | wall p99 | outcomes | bytes/response (median, max) | items | client ms p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| snap:250 | Worker | 34/50 | 0 | 1 | 1 | 1 | 0.12 | 14 | 22 | ok:34 | 163402, 166997 | 250 | 91 |
| snap:250 | Durable Object | 34/50 | 2 | 4 | 6 | 6 | 2.18 | 2 | 8 | ok:34 | 163402, 166997 | 250 | 91 |
| snap:250 | worst invocation per request | 34/50 | 2 | 4 | 6 | 6 | 2.18 |  |  |  | 163402, 166997 | 250 | 91 |
| snap:500 | Worker | 32/50 | 0 | 1 | 2 | 2 | 0.31 | 14 | 20 | ok:32 | 327379, 330944 | 500 | 118 |
| snap:500 | Durable Object | 32/50 | 3 | 4 | 4 | 4 | 2.97 | 3 | 5 | ok:32 | 327379, 330944 | 500 | 118 |
| snap:500 | worst invocation per request | 32/50 | 3 | 4 | 4 | 4 | 2.97 |  |  |  | 327379, 330944 | 500 | 118 |
| catchup-ins:250 | Durable Object | 32/50 | 2 | 2 | 4 | 4 | 1.75 | 2 | 6 | ok:32 | 232012, 234156 | 250 | 67 |
| catchup-ins:500 | Durable Object | 32/50 | 3 | 7 | 8 | 8 | 3.50 | 4 | 10 | ok:32 | 463459, 466418 | 500 | 87 |
| catchup-upd:250 | Durable Object | 31/50 | 1 | 2 | 3 | 3 | 1.29 | 1 | 3 | ok:31 | 79502, 80025 | 250 | 50 |
| catchup-upd:500 | Durable Object | 30/50 | 2 | 3 | 5 | 5 | 2.37 | 2 | 6 | ok:30 | 158937, 159412 | 500 | 56 |

Round 0 (first request of each bucket in this run; [] = its Durable Object trace item never arrived):
  snap:250: [{"role":"do","cpuTime":3,"wallTime":8},{"role":"worker","cpuTime":1,"wallTime":22}]
  snap:500: [{"role":"do","cpuTime":3,"wallTime":5},{"role":"worker","cpuTime":1,"wallTime":20}]
  catchup-ins:250: [{"role":"do","cpuTime":4,"wallTime":6}]
  catchup-ins:500: [{"role":"do","cpuTime":4,"wallTime":5}]
  catchup-upd:250: [{"role":"do","cpuTime":2,"wallTime":2}]
  catchup-upd:500: [{"role":"do","cpuTime":2,"wallTime":2}]

sent 300; without a Durable Object trace item: 109
  snap:250: sent 50, with DO trace 34
  snap:500: sent 50, with DO trace 32
  catchup-ins:250: sent 50, with DO trace 32
  catchup-ins:500: sent 50, with DO trace 32
  catchup-upd:250: sent 50, with DO trace 31
  catchup-upd:500: sent 50, with DO trace 30
non-200 responses: 0

bias check (median ms, with DO trace vs without; n in brackets):
  snap:250 (Worker wall time): 14 [34] vs - [0]
  snap:500 (Worker wall time): 14 [32] vs - [0]
  catchup-ins:250 (client round trip): 73 [32] vs 63 [18]
  catchup-ins:500 (client round trip): 87 [32] vs 75 [18]
  catchup-upd:250 (client round trip): 53 [31] vs 50 [19]
  catchup-upd:500 (client round trip): 55 [30] vs 58 [20]
