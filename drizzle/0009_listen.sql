-- 聴く (Listen): three new tables keyed by the audiobooks D1's ids. Additive only: nothing existing changes,
-- and the old Worker never reads them.
CREATE TABLE `listen_books` (
	`book_id` integer PRIMARY KEY NOT NULL,
	`cover_key` text,
	`cover_type` text,
	`cover_bytes` integer,
	`cover_source` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `listen_cards` (
	`highlight_id` integer PRIMARY KEY NOT NULL,
	`note_id` text NOT NULL,
	`book_id` integer NOT NULL,
	`track_id` integer NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `listen_cards_note` ON `listen_cards` (`note_id`);--> statement-breakpoint
CREATE TABLE `listen_translations` (
	`track_id` integer NOT NULL,
	`sentence_index` integer NOT NULL,
	`en` text NOT NULL,
	`ja` text DEFAULT '' NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`track_id`, `sentence_index`)
);
