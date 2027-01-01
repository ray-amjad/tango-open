-- iPhone app: what he really heard, as spans (heard_spans: audiobook chapters, Watch videos, later
-- podcasts), and the phones that get the one daily reminder (push_devices). The reminder's time and on/off live in
-- `settings`. Additive only: two new tables; the old Worker never reads them.
CREATE TABLE `heard_spans` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`item` text NOT NULL,
	`part` text DEFAULT '' NOT NULL,
	`from_ms` integer NOT NULL,
	`to_ms` integer NOT NULL,
	`rate` real NOT NULL,
	`started_at` integer NOT NULL,
	`ended_at` integer NOT NULL,
	`synced_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `heard_spans_started` ON `heard_spans` (`started_at`);--> statement-breakpoint
CREATE INDEX `heard_spans_synced` ON `heard_spans` (`synced_at`);--> statement-breakpoint
CREATE TABLE `push_devices` (
	`endpoint` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`sent_day` text DEFAULT '' NOT NULL,
	`last_ok_at` integer,
	`last_error` text
);
