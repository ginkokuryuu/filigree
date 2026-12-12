# GraphQL cross-check (workersInvocationsAdaptive, filigree-staging)

| window (bucket:variant) | invocations | CPU p50 (ms) | CPU p99 (ms) | p99.9 (ms) | max (ms) |
|---|---|---|---|---|---|
| get-session:request | 104 | 7.81 | 42.50 | 85.36 | 85.36 |
| sign-out:request | 104 | 7.16 | 53.78 | 85.36 | 85.36 |
| callback-google:request | 102 | 7.38 | 22.24 | 29.06 | 29.06 |
| callback-github:request | 102 | 13.20 | 43.90 | 66.53 | 66.53 |
| callback-google-new:request | 62 | 8.01 | 35.59 | 35.59 | 35.59 |
| callback-github-new:request | 62 | 8.02 | 56.70 | 56.70 | 56.70 |
| get-session:isolate | 101 | 6.72 | 42.00 | 56.70 | 56.70 |
| sign-out:isolate | 110 | 5.30 | 50.21 | 56.95 | 56.95 |
| callback-google:isolate | 101 | 8.63 | 28.41 | 31.53 | 31.53 |
| callback-github:isolate | 103 | 5.77 | 21.61 | 23.62 | 23.62 |
| callback-google-new:isolate | 65 | 6.74 | 28.15 | 28.15 | 28.15 |
| callback-github-new:isolate | 62 | 7.22 | 26.05 | 26.05 | 26.05 |
| raw-session:request (2nd deploy) | 103 | 1.25 | 33.90 | 45.88 | 45.88 |
| get-session:isolate (2nd deploy) | 103 | 3.81 | 16.86 | 33.90 | 33.90 |
| raw-callback-google:request (3rd deploy) | 102 | 1.82 | 5.99 | 11.13 | 11.13 |
| raw-callback-github:request (3rd deploy) | 99 | 1.29 | 7.90 | 7.90 | 7.90 |
| raw-callback-google-new:request (3rd deploy) | 64 | 1.43 | 7.90 | 7.90 | 7.90 |
| raw-callback-github-new:request (3rd deploy) | 67 | 1.13 | 29.09 | 29.09 | 29.09 |
| callback-google:isolate (3rd deploy) | 76 | 6.51 | 39.90 | 39.90 | 39.90 |
