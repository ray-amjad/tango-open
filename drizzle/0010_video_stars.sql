-- Watch: a 1–5 star "did I like it" rating per video, beside the difficulty rating. Additive: a
-- nullable column, so the old Worker keeps working and old videos read as "not rated".
ALTER TABLE `videos` ADD `stars` integer;
