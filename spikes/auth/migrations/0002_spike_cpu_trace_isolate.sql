-- Spike 0.10 only: which isolate served the invocation, its request number in that isolate (1 = the isolate's
-- first request), and the auth variant (`request` = new betterAuth() per request, `isolate` = one per isolate).
ALTER TABLE `cpu_trace` ADD `iso` text;
--> statement-breakpoint
ALTER TABLE `cpu_trace` ADD `iso_n` integer;
--> statement-breakpoint
ALTER TABLE `cpu_trace` ADD `variant` text;
