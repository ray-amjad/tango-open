-- Listen > Passive: the parts that come back, and which listening was passive. Additive only: the old
-- Worker never reads them.
CREATE TABLE `passive_parts` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`kind` text NOT NULL,
	`item` text NOT NULL,
	`part` text DEFAULT '' NOT NULL,
	`from_ms` integer NOT NULL,
	`to_ms` integer NOT NULL,
	`repeats` integer DEFAULT 0 NOT NULL,
	`last_heard_at` integer NOT NULL,
	`due_at` integer NOT NULL,
	`retired_at` integer,
	`skipped_until` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `passive_parts_place` ON `passive_parts` (`kind`,`item`,`part`,`from_ms`);--> statement-breakpoint
ALTER TABLE `heard_spans` ADD `passive_part` integer;--> statement-breakpoint
CREATE INDEX `heard_spans_passive` ON `heard_spans` (`passive_part`);