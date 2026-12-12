# Node profile of the Better Auth config (scripts/profile.ts, 400 iterations, then scripts/profile-summary.ts)

```
Node v26.13.0, 400 iterations; ms, wall time of in-memory work (no network), last half only:
A: betterAuth() + first handler setup (construct only) p50 0.11  p99 0.20  first 0.4
sign-in/social (google)                              p50 0.83  p99 2.99  first 50.9
callback google (variant A: fresh instance)          p50 2.09  p99 4.01  first 16.4
get-session (variant A)                              p50 0.92  p99 1.93  first 4.3
get-session (variant B: isolate instance)            p50 0.65  p99 1.11  first 1.9
sign-out (variant B)                                 p50 1.08  p99 3.43  first 3.4
sign-in/social (github)                              p50 0.83  p99 3.04  first 2.0
callback github (variant A: fresh instance)          p50 2.19  p99 4.33  first 5.2

samples: 2587, duration 4158 ms

self time by package:
   22.8 %  node: builtins
   13.9 %  (native / V8: GC, compile, builtins)
   13.1 %  @better-auth/core
   13.0 %  drizzle-orm
    7.8 %  spike code
    6.2 %  better-auth
    4.9 %  better-call
    4.4 %  (program)
    4.1 %  (garbage collector)
    3.4 %  zod
    2.3 %  (idle)
    1.7 %  rou3
    0.8 %  @better-fetch/fetch
    0.7 %  @better-auth/drizzle-adapter
    0.6 %  wasm://wasm/00ad0bc6

top 25 functions (self):
    7.1 %  drizzle.schema.schema spike code
    5.1 %  is drizzle-orm
    4.9 %  get node: builtins
    4.4 %  (program) (program)
    4.1 %  (garbage collector) (garbage collector)
    3.8 %  read (native / V8: GC, compile, builtins)
    3.7 %  getEnvVar @better-auth/core
    3.0 %  internalModuleStat (native / V8: GC, compile, builtins)
    2.4 %  compileSourceTextModule node: builtins
    2.3 %  (idle) (idle)
    1.9 %  (anonymous) drizzle-orm
    1.4 %  buildQueryFromSourceParams drizzle-orm
    1.4 %  createInternalContext better-call
    1.3 %  open (native / V8: GC, compile, builtins)
    1.2 %  parse (native / V8: GC, compile, builtins)
    1.2 %  (anonymous) @better-auth/core
    1.2 %  handler better-auth
    1.1 %  getPackageScopeConfig node: builtins
    1.0 %  init zod
    1.0 %  addRoute rou3
    0.9 %  (anonymous) better-auth
    0.9 %  resolveDatabaseSchemaIndexes @better-auth/core
    0.9 %  close (native / V8: GC, compile, builtins)
    0.8 %  getColorDepth @better-auth/core
    0.8 %  (anonymous) node: builtins
```
