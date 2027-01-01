-- Extra new cards for today, per deck. One row per deck and app day; only today's
-- row is read, so the next day is back to the deck's newPerDay with no cleanup. Additive: a new table only; the old Worker never reads it.
CREATE TABLE `deck_day_extras` (
	`deck_id` text NOT NULL,
	`day` integer NOT NULL,
	`extra_new` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`deck_id`, `day`)
);
