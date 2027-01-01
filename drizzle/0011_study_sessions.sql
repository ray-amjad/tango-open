-- Daily session timer: one row per timed flashcard session, so today's minutes toward the 20-min goal
-- sum across devices. Additive: a new table only; the old Worker never reads it.
CREATE TABLE `study_sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`day` integer NOT NULL,
	`ms` integer NOT NULL,
	`cards` integer DEFAULT 0 NOT NULL,
	`started_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `study_sessions_day` ON `study_sessions` (`day`);