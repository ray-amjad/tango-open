ALTER TABLE `shadow_days` ADD `focus` text;
--> statement-breakpoint
CREATE TABLE `shadow_day_notes` (
  `day` integer PRIMARY KEY NOT NULL,
  `text` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `shadowing_recordings` ADD `feedback_text` text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE `shadowing_recordings` ADD `feedback_tags_json` text NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE `shadowing_recordings` ADD `drill` integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE `shadowing_recordings` ADD `reviewed_at` integer;
