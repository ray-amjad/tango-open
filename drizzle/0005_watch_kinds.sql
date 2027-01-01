-- 見る gets two kinds of video: hybrid (today's) and summary (a narrated i+1 summary we made of a source video).
-- Additive except for the index swap: CI applies this before the new Worker deploys, so the old Worker briefly runs on
-- it. That is safe: the old Worker never uses ON CONFLICT(youtube_id) (publish looks the row up, then updates or
-- inserts), its inserts get kind 'hybrid' by default, and (kind, youtube_id) is at least as strict for hybrid rows as
-- the old index was. The new unique index is created before the old one is dropped, so uniqueness never lapses.
ALTER TABLE `videos` ADD `kind` text DEFAULT 'hybrid' NOT NULL;--> statement-breakpoint
ALTER TABLE `videos` ADD `source_lang` text DEFAULT 'ja' NOT NULL;--> statement-breakpoint
ALTER TABLE `videos` ADD `source_title` text;--> statement-breakpoint
ALTER TABLE `videos` ADD `source_channel` text;--> statement-breakpoint
ALTER TABLE `videos` ADD `narrator` text;--> statement-breakpoint
CREATE UNIQUE INDEX `videos_kind_youtube_id` ON `videos` (`kind`,`youtube_id`);--> statement-breakpoint
CREATE INDEX `videos_kind_created` ON `videos` (`kind`,`created_at`);--> statement-breakpoint
DROP INDEX `videos_youtube_id`;
