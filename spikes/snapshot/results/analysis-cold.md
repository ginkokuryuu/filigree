run=s07r3 phases=cold take=all; CPU and wall time in ms (wrangler tail, integer ms)
| bucket | invocation | n (captured/sent) | CPU p50 | CPU p90 | CPU p99 | CPU max | CPU mean | wall p50 | wall p99 | outcomes | bytes/response (median, max) | items | client ms p50 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| snap:250 | Worker | 5/5 | 3 | 13 | 13 | 13 | 4.60 | 39 | 78 | ok:5 | 164803, 165603 | 250 | 484 |
| snap:250 | Durable Object | 5/5 | 5 | 5 | 5 | 5 | 4.60 | 10 | 30 | ok:5 | 164803, 165603 | 250 | 484 |
| snap:250 | worst invocation per request | 5/5 | 5 | 13 | 13 | 13 | 6.60 |  |  |  | 164803, 165603 | 250 | 484 |
| catchup-ins:250 | Durable Object | 5/5 | 4 | 6 | 6 | 6 | 4.20 | 9 | 12 | ok:5 | 231971, 233733 | 250 | 75 |

Round 0 (first request of each bucket in this run; [] = its Durable Object trace item never arrived):
  snap:250: [{"role":"do","cpuTime":3,"wallTime":30},{"role":"worker","cpuTime":13,"wallTime":78}]
  catchup-ins:250: [{"role":"do","cpuTime":6,"wallTime":11}]

sent 10; without a Durable Object trace item: 0
  snap:250: sent 5, with DO trace 5
  catchup-ins:250: sent 5, with DO trace 5
non-200 responses: 0

bias check (median ms, with DO trace vs without; n in brackets):
  snap:250 (Worker wall time): 39 [5] vs - [0]
  catchup-ins:250 (client round trip): 75 [5] vs - [0]
