-- 見る lines: per-cue English + word tokens (video_lines, written over MCP put_video_lines), the paid AI
-- answers cache (ai_cache: line Explain and word cards, Claude Haiku through AI Gateway), and the word the learner picked in a
-- word card's Save (mine_requests.word). Additive only: two new tables and a nullable column; the old Worker never reads them.
CREATE TABLE `ai_cache` (
	`key` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`model` text NOT NULL,
	`result_json` text NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `video_lines` (
	`video_id` text NOT NULL,
	`cue` integer NOT NULL,
	`en` text NOT NULL,
	`tokens_json` text DEFAULT '[]' NOT NULL,
	`ja` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`video_id`, `cue`)
);
--> statement-breakpoint
ALTER TABLE `mine_requests` ADD `word` text;