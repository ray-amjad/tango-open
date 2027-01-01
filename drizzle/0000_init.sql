CREATE TABLE `cards` (
	`id` text PRIMARY KEY NOT NULL,
	`anki_card_id` integer,
	`note_id` text NOT NULL,
	`deck_id` text NOT NULL,
	`type` text NOT NULL,
	`queue` text NOT NULL,
	`due_day` integer,
	`due_at` integer,
	`new_position` integer,
	`step` integer DEFAULT 0 NOT NULL,
	`interval_days` integer DEFAULT 0 NOT NULL,
	`stability` real,
	`difficulty` real,
	`last_review_at` integer,
	`reps` integer DEFAULT 0 NOT NULL,
	`lapses` integer DEFAULT 0 NOT NULL,
	`flag` integer DEFAULT 0 NOT NULL,
	`buried_until_day` integer,
	`version` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `cards_anki_id` ON `cards` (`anki_card_id`);--> statement-breakpoint
CREATE INDEX `cards_note` ON `cards` (`note_id`);--> statement-breakpoint
CREATE INDEX `cards_deck_queue_day` ON `cards` (`deck_id`,`queue`,`due_day`);--> statement-breakpoint
CREATE INDEX `cards_deck_queue_at` ON `cards` (`deck_id`,`queue`,`due_at`);--> statement-breakpoint
CREATE INDEX `cards_deck_queue_pos` ON `cards` (`deck_id`,`queue`,`new_position`);--> statement-breakpoint
CREATE TABLE `deck_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`new_per_day` integer NOT NULL,
	`reviews_per_day` integer NOT NULL,
	`learn_steps_json` text NOT NULL,
	`relearn_steps_json` text NOT NULL,
	`desired_retention` real NOT NULL,
	`fsrs_params_json` text NOT NULL,
	`max_interval` integer NOT NULL,
	`leech_threshold` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `decks` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`config_id` text NOT NULL,
	`anki_deck_id` integer,
	`position` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `login_attempts` (
	`window_start` integer PRIMARY KEY NOT NULL,
	`count` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `mcp_log` (
	`id` text PRIMARY KEY NOT NULL,
	`at` integer NOT NULL,
	`tool` text NOT NULL,
	`args_json` text NOT NULL,
	`result_summary` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `media` (
	`key` text PRIMARY KEY NOT NULL,
	`sha256` text NOT NULL,
	`content_type` text NOT NULL,
	`bytes` integer NOT NULL,
	`ref_count` integer DEFAULT 0 NOT NULL,
	`original_name` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `notes` (
	`id` text PRIMARY KEY NOT NULL,
	`anki_note_id` integer,
	`word_form` text DEFAULT '' NOT NULL,
	`reading` text DEFAULT '' NOT NULL,
	`sentence` text DEFAULT '' NOT NULL,
	`sentence_audio_key` text,
	`explanation_audio_key` text,
	`picture_key` text,
	`picture_text` text DEFAULT '' NOT NULL,
	`explanation` text DEFAULT '' NOT NULL,
	`definition` text DEFAULT '' NOT NULL,
	`pitch_json` text,
	`pitch_html` text DEFAULT '' NOT NULL,
	`frequency_yomitan` text DEFAULT '' NOT NULL,
	`frequency_addon` text DEFAULT '' NOT NULL,
	`source_url` text DEFAULT '' NOT NULL,
	`previous_versions` text DEFAULT '' NOT NULL,
	`ai_instructions` text DEFAULT '' NOT NULL,
	`tags_json` text DEFAULT '[]' NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `notes_anki_id` ON `notes` (`anki_note_id`);--> statement-breakpoint
CREATE INDEX `notes_word` ON `notes` (`word_form`,`reading`);--> statement-breakpoint
CREATE TABLE `pitch_dict` (
	`word` text NOT NULL,
	`reading` text NOT NULL,
	`accents_json` text NOT NULL,
	`source` text NOT NULL,
	PRIMARY KEY(`word`, `reading`, `source`)
);
--> statement-breakpoint
CREATE INDEX `pitch_reading` ON `pitch_dict` (`reading`);--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`card_id` text NOT NULL,
	`kind` text NOT NULL,
	`rating` integer NOT NULL,
	`reviewed_at` integer NOT NULL,
	`duration_ms` integer DEFAULT 0 NOT NULL,
	`interval_days` integer DEFAULT 0 NOT NULL,
	`last_interval_days` integer DEFAULT 0 NOT NULL,
	`factor` integer DEFAULT 0 NOT NULL,
	`state_before_json` text,
	`state_after_json` text,
	`source` text NOT NULL,
	`anki_revlog_id` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `reviews_anki_id` ON `reviews` (`anki_revlog_id`);--> statement-breakpoint
CREATE INDEX `reviews_card_time` ON `reviews` (`card_id`,`reviewed_at`);--> statement-breakpoint
CREATE INDEX `reviews_time` ON `reviews` (`reviewed_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value_json` text NOT NULL
);
