-- 見る quiz in English: optional English question, reference answer and key points, shown under the
-- Japanese. Additive: nullable columns, so the old Worker keeps working and old items read as "no English".
ALTER TABLE `quiz_items` ADD `question_en` text;--> statement-breakpoint
ALTER TABLE `quiz_items` ADD `reference_en` text;--> statement-breakpoint
ALTER TABLE `quiz_items` ADD `key_points_en_json` text;