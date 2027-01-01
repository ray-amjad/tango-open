-- A daily shadowing list, separate from reviews and shadow_marks. Kept off until shadow_daily is enabled.
CREATE TABLE `shadow_days` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `day` integer NOT NULL,
  `position` integer NOT NULL,
  `kind` text NOT NULL CHECK (`kind` IN ('card','book','video')),
  `note_id` text,
  `track_id` integer,
  `start_ms` integer,
  `video_id` text,
  `cue` integer,
  `why` text NOT NULL CHECK (`why` IN ('again','new')),
  `reason` text NOT NULL,
  `picked_by` text NOT NULL CHECK (`picked_by` IN ('agent','tango')),
  `carried` integer NOT NULL DEFAULT 0,
  `done_at` integer,
  `created_at` integer NOT NULL,
  CHECK (`position` BETWEEN 0 AND 9)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `shadow_days_day_position` ON `shadow_days` (`day`, `position`);
