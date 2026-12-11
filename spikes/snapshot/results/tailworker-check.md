```
AE points for s07r4: 130 (sample intervals: 1,4,3,2)
worker: expected 100, Tail Worker 68, live tail 100, both 68, cpuTime differs in 0
do: expected 180, Tail Worker 61, live tail 120, both 41, cpuTime differs in 0
AE SQL: SELECT blob2 AS role, count() AS points, sum(_sample_interval) AS represented FROM filigree_spike_snapshot WHERE index1 = 's07r4' GROUP BY role
[{"role":"worker","points":"69","represented":"101"},{"role":"do","points":"61","represented":"181"}]
```
