-- The audiobook app's tables, in Tango's own database (before: the separate D1 `audiobooks`).
-- IF NOT EXISTS: in production the copy brought them, with their rows; everywhere else this makes them.
-- Raw SQL, no drizzle schema (src/server/listen). word_id and sentence_id in highlights are the ids when saved, not foreign keys:
-- a new transcript replaces words and sentences. Times are SQLite CURRENT_TIMESTAMP text (UTC).
CREATE TABLE IF NOT EXISTS books (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  author TEXT,
  audio_path TEXT NOT NULL,
  shelf TEXT NOT NULL DEFAULT 'library' CHECK (shelf IN ('listening', 'unlistened', 'listened', 'library')),
  finished_at TEXT,
  is_available INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS tracks (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  sort_index INTEGER NOT NULL,
  filename TEXT NOT NULL,
  title TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  audio_key TEXT NOT NULL,
  file_rel_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  uploaded INTEGER NOT NULL DEFAULT 0,
  is_available INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'uploading', 'queued', 'processing', 'saving', 'completed', 'error')),
  assembly_transcript_id TEXT,
  error TEXT,
  word_count INTEGER NOT NULL DEFAULT 0,
  segmentation_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (book_id, filename)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tracks_book_sort ON tracks (book_id, sort_index);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS tracks_status ON tracks (status, book_id, sort_index);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sentences (
  id INTEGER PRIMARY KEY,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  sentence_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  speaker TEXT,
  UNIQUE (track_id, sentence_index)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS sentences_track_time ON sentences (track_id, start_ms, end_ms);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS words (
  id INTEGER PRIMARY KEY,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  sentence_id INTEGER REFERENCES sentences(id) ON DELETE SET NULL,
  word_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  confidence REAL,
  speaker TEXT,
  UNIQUE (track_id, word_index)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS words_track_time ON words (track_id, start_ms, end_ms);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS words_sentence ON words (sentence_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS explanation_cache (
  cache_key TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  provider_version TEXT NOT NULL,
  word TEXT NOT NULL,
  sentence TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS track_playback_progress (
  track_id INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  book_id INTEGER NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  position_ms INTEGER NOT NULL DEFAULT 0,
  playback_rate REAL NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS track_playback_progress_book_updated ON track_playback_progress (book_id, updated_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS track_playback_progress_updated ON track_playback_progress (updated_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS shadowing_recordings (
  id TEXT PRIMARY KEY,
  track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  sentence_start_ms INTEGER NOT NULL,
  sentence_end_ms INTEGER NOT NULL,
  sentence_text TEXT NOT NULL,
  speaker TEXT,
  take_number INTEGER NOT NULL,
  r2_key TEXT NOT NULL UNIQUE,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (track_id, sentence_start_ms, sentence_end_ms, take_number)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS shadowing_recordings_sentence ON shadowing_recordings (track_id, sentence_start_ms, sentence_end_ms, created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS highlights (
  id INTEGER PRIMARY KEY,
  book_id INTEGER NOT NULL REFERENCES books(id),
  track_id INTEGER NOT NULL REFERENCES tracks(id),
  word_id INTEGER,
  sentence_id INTEGER,
  word TEXT NOT NULL,
  sentence TEXT NOT NULL,
  word_start_ms INTEGER NOT NULL,
  word_end_ms INTEGER NOT NULL,
  sentence_start_ms INTEGER NOT NULL,
  sentence_end_ms INTEGER NOT NULL,
  explanation_json TEXT NOT NULL,
  note TEXT,
  exported_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (track_id, word_start_ms, word)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS highlights_created ON highlights (created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS highlights_book_created ON highlights (book_id, created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS explanation_cache_word_sentence ON explanation_cache (word, sentence);
