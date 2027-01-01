-- 見る card coverage: one row per domain per day (record_card_coverage). Additive: a new table only.
CREATE TABLE `card_coverage` (
	`date` text NOT NULL,
	`domain` text NOT NULL,
	`coverage` real NOT NULL,
	`videos` integer NOT NULL,
	`missing_json` text DEFAULT '[]' NOT NULL,
	`recorded_at` integer NOT NULL,
	PRIMARY KEY(`date`, `domain`)
);
