CREATE TABLE `mine_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`cue` integer NOT NULL,
	`cue_text` text NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`video_card_id` text,
	`created_at` integer NOT NULL,
	`fulfilled_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `mine_requests_cue` ON `mine_requests` (`video_id`,`cue`);--> statement-breakpoint
CREATE INDEX `mine_requests_status` ON `mine_requests` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `quiz_answers` (
	`id` text PRIMARY KEY NOT NULL,
	`quiz_item_id` text NOT NULL,
	`video_id` text NOT NULL,
	`answer_text` text NOT NULL,
	`self_rating` text NOT NULL,
	`answered_at` integer NOT NULL,
	`feedback_text` text,
	`feedback_at` integer
);
--> statement-breakpoint
CREATE INDEX `quiz_answers_item` ON `quiz_answers` (`quiz_item_id`,`answered_at`);--> statement-breakpoint
CREATE INDEX `quiz_answers_time` ON `quiz_answers` (`answered_at`);--> statement-breakpoint
CREATE TABLE `quiz_items` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`position` integer NOT NULL,
	`start_s` real NOT NULL,
	`end_s` real NOT NULL,
	`question` text NOT NULL,
	`reference` text NOT NULL,
	`key_points_json` text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
CREATE INDEX `quiz_items_video` ON `quiz_items` (`video_id`,`position`);--> statement-breakpoint
CREATE TABLE `video_cards` (
	`id` text PRIMARY KEY NOT NULL,
	`video_id` text NOT NULL,
	`position` integer NOT NULL,
	`cue` integer,
	`word_form` text NOT NULL,
	`payload_json` text NOT NULL,
	`state` text NOT NULL,
	`source` text DEFAULT 'publish' NOT NULL,
	`note_id` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `video_cards_video` ON `video_cards` (`video_id`,`position`);--> statement-breakpoint
CREATE INDEX `video_cards_updated` ON `video_cards` (`updated_at`);--> statement-breakpoint
CREATE TABLE `videos` (
	`id` text PRIMARY KEY NOT NULL,
	`youtube_id` text NOT NULL,
	`title` text NOT NULL,
	`channel` text DEFAULT '' NOT NULL,
	`duration_s` real NOT NULL,
	`domain` text DEFAULT '' NOT NULL,
	`coverage` real,
	`speed` text DEFAULT '' NOT NULL,
	`speakers` integer,
	`difficulty` text NOT NULL,
	`video_key` text NOT NULL,
	`thumb_key` text,
	`help_json` text NOT NULL,
	`transcript_json` text NOT NULL,
	`status` text DEFAULT 'ready' NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`position_s` real DEFAULT 0 NOT NULL,
	`max_position_s` real DEFAULT 0 NOT NULL,
	`watched_s` real DEFAULT 0 NOT NULL,
	`last_watched_at` integer,
	`completed_at` integer,
	`rating` text,
	`rated_at` integer,
	`saved_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `videos_youtube_id` ON `videos` (`youtube_id`);--> statement-breakpoint
CREATE INDEX `videos_created` ON `videos` (`created_at`);