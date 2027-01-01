CREATE TABLE `listen_furigana` (
	`track_id` integer PRIMARY KEY NOT NULL,
	`lines_json` text NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `podcast_episodes` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`book_id` integer NOT NULL,
	`guid` text NOT NULL,
	`title` text NOT NULL,
	`description` text DEFAULT '' NOT NULL,
	`audio_url` text NOT NULL,
	`published_at` integer NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`state` text DEFAULT 'none' NOT NULL,
	`auto` integer DEFAULT false NOT NULL,
	`queued_at` integer,
	`started_at` integer,
	`attempts` integer DEFAULT 0 NOT NULL,
	`error` text,
	`track_id` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `podcast_episodes_guid` ON `podcast_episodes` (`book_id`,`guid`);--> statement-breakpoint
CREATE INDEX `podcast_episodes_date` ON `podcast_episodes` (`book_id`,`published_at`);--> statement-breakpoint
CREATE INDEX `podcast_episodes_state` ON `podcast_episodes` (`state`);--> statement-breakpoint
CREATE TABLE `podcast_usage` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`episode_id` integer NOT NULL,
	`month` text NOT NULL,
	`duration_ms` integer NOT NULL,
	`started_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `podcast_usage_month` ON `podcast_usage` (`month`);--> statement-breakpoint
CREATE TABLE `podcasts` (
	`book_id` integer PRIMARY KEY NOT NULL,
	`feed_url` text NOT NULL,
	`followed` integer DEFAULT true NOT NULL,
	`followed_at` integer NOT NULL,
	`checked_at` integer DEFAULT 0 NOT NULL,
	`check_error` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `podcasts_feed_url_unique` ON `podcasts` (`feed_url`);