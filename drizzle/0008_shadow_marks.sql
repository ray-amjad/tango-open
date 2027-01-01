-- Shadow mode: skips with a reason and "Got it" per note. Additive: a new table, nothing else
-- changes; the old Worker never reads it. Revisit itself is derived from recordings.
CREATE TABLE `shadow_marks` (
	`note_id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`until_at` integer,
	`created_at` integer NOT NULL
);
