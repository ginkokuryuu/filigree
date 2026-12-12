-- Spike 0.10 only: one row per trace item of `filigree-staging` while the spike runs, written by the Tail
-- Worker (tail/index.ts). A D1 sink instead of Analytics Engine because AE samples points (decision 0002 saw
-- sample intervals of 1 to 4 at a few writes per second), and the manual callback samples are too few to lose.
-- Only the path is stored (never the query string, which carries the OAuth code and state), and no
-- headers, cookies, emails or IPs.
CREATE TABLE `cpu_trace` (
	`id` integer PRIMARY KEY AUTOINCREMENT,
	`ts` integer NOT NULL,          -- eventTimestamp, ms
	`version` text,                 -- scriptVersion.id
	`method` text,
	`path` text,
	`status` integer,
	`outcome` text,
	`cpu_ms` integer,
	`wall_ms` integer,
	`run` text                      -- x-spike-run request header, set by scripts/load.ts; null for browser traffic
);
