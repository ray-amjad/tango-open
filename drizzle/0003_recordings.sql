CREATE TABLE `recordings` (
	`id` text PRIMARY KEY NOT NULL,
	`note_id` text NOT NULL,
	`key` text NOT NULL,
	`content_type` text NOT NULL,
	`bytes` integer NOT NULL,
	`duration_ms` integer NOT NULL,
	`take` integer NOT NULL,
	`speed` real NOT NULL,
	`mode` text NOT NULL,
	`source` text NOT NULL,
	`created_at` integer NOT NULL,
	`feedback_text` text DEFAULT '' NOT NULL,
	`feedback_tags_json` text DEFAULT '[]' NOT NULL,
	`drill` integer DEFAULT false NOT NULL,
	`reviewed_at` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `recordings_key` ON `recordings` (`key`);--> statement-breakpoint
CREATE INDEX `recordings_note` ON `recordings` (`note_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `recordings_created` ON `recordings` (`created_at`);