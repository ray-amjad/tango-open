import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, real, primaryKey, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  MINE_STATUSES,
  QUIZ_SELF_RATINGS,
  RECORDING_MODES,
  RECORDING_SOURCES,
  SHADOW_MARK_KINDS,
  VIDEO_CARD_STATES,
  VIDEO_DIFFICULTIES,
  VIDEO_RATINGS,
  VIDEO_KINDS,
  VIDEO_STATUSES,
} from "@/lib/contract";
import { HEARD_KINDS } from "@/lib/heard";
import { CARD_TYPES } from "@/lib/scheduler";

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  valueJson: text("value_json").notNull(),
});

export const deckConfigs = sqliteTable("deck_configs", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  newPerDay: integer("new_per_day").notNull(),
  reviewsPerDay: integer("reviews_per_day").notNull(),
  learnStepsJson: text("learn_steps_json").notNull(), // minutes, e.g. [1,10]
  relearnStepsJson: text("relearn_steps_json").notNull(),
  desiredRetention: real("desired_retention").notNull(),
  fsrsParamsJson: text("fsrs_params_json").notNull(), // 21 FSRS-6 weights
  maxInterval: integer("max_interval").notNull(),
  leechThreshold: integer("leech_threshold").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const decks = sqliteTable("decks", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  configId: text("config_id").notNull(),
  ankiDeckId: integer("anki_deck_id"),
  position: integer("position").notNull().default(0),
});

export const notes = sqliteTable(
  "notes",
  {
    id: text("id").primaryKey(),
    ankiNoteId: integer("anki_note_id"),
    wordForm: text("word_form").notNull().default(""),
    reading: text("reading").notNull().default(""),
    sentence: text("sentence").notNull().default(""),
    sentenceAudioKey: text("sentence_audio_key"),
    explanationAudioKey: text("explanation_audio_key"),
    pictureKey: text("picture_key"),
    pictureText: text("picture_text").notNull().default(""),
    explanation: text("explanation").notNull().default(""),
    english: text("english").notNull().default(""), // English version of the explanation, hidden until asked for
    definition: text("definition").notNull().default(""),
    pitchJson: text("pitch_json"), // see src/lib/pitch.ts PitchData
    pitchHtml: text("pitch_html").notNull().default(""), // original field when it could not be parsed
    frequencyYomitan: text("frequency_yomitan").notNull().default(""),
    frequencyAddon: text("frequency_addon").notNull().default(""),
    sourceUrl: text("source_url").notNull().default(""),
    previousVersions: text("previous_versions").notNull().default(""),
    aiInstructions: text("ai_instructions").notNull().default(""),
    tagsJson: text("tags_json").notNull().default("[]"),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    deletedAt: integer("deleted_at"),
  },
  (t) => [
    uniqueIndex("notes_anki_id").on(t.ankiNoteId),
    index("notes_word").on(t.wordForm, t.reading),
    // The few notes waiting for the AI; their cards are held out of review (src/server/study.ts AI_PENDING).
    index("notes_ai_pending").on(t.id).where(sql`ai_instructions <> ''`),
  ],
);

export const CARD_QUEUES = ["new", "learning", "review", "suspended", "buried"] as const;

export const cards = sqliteTable(
  "cards",
  {
    id: text("id").primaryKey(),
    ankiCardId: integer("anki_card_id"),
    noteId: text("note_id").notNull(),
    deckId: text("deck_id").notNull(),
    type: text("type", { enum: CARD_TYPES }).notNull(),
    queue: text("queue", { enum: CARD_QUEUES }).notNull(),
    dueDay: integer("due_day"), // review cards: day number since crt
    dueAt: integer("due_at"), // learning/relearning cards: epoch ms
    newPosition: integer("new_position"),
    step: integer("step").notNull().default(0), // index into (re)learning steps
    intervalDays: integer("interval_days").notNull().default(0),
    stability: real("stability"),
    difficulty: real("difficulty"),
    lastReviewAt: integer("last_review_at"),
    reps: integer("reps").notNull().default(0),
    lapses: integer("lapses").notNull().default(0),
    flag: integer("flag").notNull().default(0),
    buriedUntilDay: integer("buried_until_day"),
    version: integer("version").notNull().default(1),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("cards_anki_id").on(t.ankiCardId),
    index("cards_note").on(t.noteId),
    index("cards_deck_queue_day").on(t.deckId, t.queue, t.dueDay),
    index("cards_deck_queue_at").on(t.deckId, t.queue, t.dueAt),
    index("cards_deck_queue_pos").on(t.deckId, t.queue, t.newPosition),
  ],
);

export const REVIEW_KINDS = ["import_baseline", "learn", "review", "relearn", "manual"] as const;

export const reviews = sqliteTable(
  "reviews",
  {
    id: text("id").primaryKey(),
    cardId: text("card_id").notNull(),
    kind: text("kind", { enum: REVIEW_KINDS }).notNull(),
    rating: integer("rating").notNull(), // 0 manual, 1 again, 2 hard, 3 good, 4 easy
    reviewedAt: integer("reviewed_at").notNull(),
    durationMs: integer("duration_ms").notNull().default(0),
    intervalDays: integer("interval_days").notNull().default(0),
    lastIntervalDays: integer("last_interval_days").notNull().default(0),
    factor: integer("factor").notNull().default(0),
    stateBeforeJson: text("state_before_json"),
    stateAfterJson: text("state_after_json"),
    source: text("source", { enum: ["anki", "web", "mcp"] }).notNull(),
    ankiRevlogId: integer("anki_revlog_id"),
  },
  (t) => [uniqueIndex("reviews_anki_id").on(t.ankiRevlogId), index("reviews_card_time").on(t.cardId, t.reviewedAt), index("reviews_time").on(t.reviewedAt)],
);

/** A timed flashcard session (the Decks home's "Daily session"): how long it ran with the app on screen. The client
 *  sends the session's running total, so a resend or an older total never lowers it. `day` is the app day (04:00
 *  rollover) the session started on; today's minutes toward the goal are the sum over today's rows. */
export const studySessions = sqliteTable(
  "study_sessions",
  {
    id: text("id").primaryKey(),
    day: integer("day").notNull(),
    ms: integer("ms").notNull(),
    cards: integer("cards").notNull().default(0),
    startedAt: integer("started_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("study_sessions_day").on(t.day)],
);

/** Extra new cards for one deck on one app day (the Decks home's + on a deck row), on top of its config's newPerDay.
 *  Only the row for today is read, so tomorrow the deck is back to its normal limit with nothing to clean up. */
export const deckDayExtras = sqliteTable(
  "deck_day_extras",
  {
    deckId: text("deck_id").notNull(),
    day: integer("day").notNull(),
    extraNew: integer("extra_new").notNull().default(0),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.deckId, t.day] })],
);

export const media = sqliteTable("media", {
  key: text("key").primaryKey(), // media/<sha256>.<ext>
  sha256: text("sha256").notNull(),
  contentType: text("content_type").notNull(),
  bytes: integer("bytes").notNull(),
  refCount: integer("ref_count").notNull().default(0),
  originalName: text("original_name"),
  createdAt: integer("created_at").notNull(),
});


/** Shadowing takes (audio at `key`, rec/<id>.<ext> in MEDIA). A take is never edited: only the feedback columns,
 *  written by Claude over MCP (save_recording_feedback), change. */
export const recordings = sqliteTable(
  "recordings",
  {
    id: text("id").primaryKey(), // ULID, also the key's file name
    noteId: text("note_id").notNull(),
    key: text("key").notNull(),
    contentType: text("content_type").notNull(),
    bytes: integer("bytes").notNull(),
    durationMs: integer("duration_ms").notNull(),
    take: integer("take").notNull(), // take number within its card's shadow round (1, 2, …)
    speed: real("speed").notNull(), // native playbackRate while shadowing: 0.75, 0.85 or 1
    mode: text("mode", { enum: RECORDING_MODES }).notNull(),
    source: text("source", { enum: RECORDING_SOURCES }).notNull(),
    createdAt: integer("created_at").notNull(),
    feedbackText: text("feedback_text").notNull().default(""),
    feedbackTagsJson: text("feedback_tags_json").notNull().default("[]"),
    drill: integer("drill", { mode: "boolean" }).notNull().default(false),
    reviewedAt: integer("reviewed_at"),
  },
  (t) => [uniqueIndex("recordings_key").on(t.key), index("recordings_note").on(t.noteId, t.createdAt), index("recordings_created").on(t.createdAt)],
);

/** Shadow mode marks: one per note at most. A skip with its reason, or "Got it" (graduated). Until
 *  `until_at` (null: forever) the note is left out of Fresh and Revisit. Removing the row is the undo. Revisit itself
 *  is derived from `recordings`; this is the only state Shadow mode adds. */
export const shadowMarks = sqliteTable("shadow_marks", {
  noteId: text("note_id").primaryKey(),
  kind: text("kind", { enum: SHADOW_MARK_KINDS }).notNull(),
  untilAt: integer("until_at"),
  createdAt: integer("created_at").notNull(),
});

/** A prepared daily shadowing list. Completion is separate from cards, reviews and shadow_marks. */
export const shadowDays = sqliteTable(
  "shadow_days",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    day: integer("day").notNull(),
    position: integer("position").notNull(),
    kind: text("kind", { enum: ["card", "book", "video"] }).notNull(),
    noteId: text("note_id"),
    trackId: integer("track_id"),
    /** A book sentence is its track and start time: `sentences` ids are reused when a transcript is put again. */
    startMs: integer("start_ms"),
    videoId: text("video_id"),
    cue: integer("cue"),
    why: text("why", { enum: ["again", "new"] }).notNull(),
    reason: text("reason").notNull(),
    focus: text("focus"),
    pickedBy: text("picked_by", { enum: ["agent", "tango"] }).notNull(),
    carried: integer("carried").notNull().default(0),
    doneAt: integer("done_at"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [uniqueIndex("shadow_days_day_position").on(t.day, t.position)],
);

export const shadowDayNotes = sqliteTable("shadow_day_notes", {
  day: integer("day").primaryKey(),
  text: text("text").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** Book and podcast takes live in the Listen tables, created by the hand-written audiobook migration. */
export const shadowingRecordings = sqliteTable("shadowing_recordings", {
  id: text("id").primaryKey(),
  trackId: integer("track_id").notNull(),
  sentenceStartMs: integer("sentence_start_ms").notNull(),
  sentenceEndMs: integer("sentence_end_ms").notNull(),
  sentenceText: text("sentence_text").notNull(),
  speaker: text("speaker"),
  takeNumber: integer("take_number").notNull(),
  r2Key: text("r2_key").notNull(),
  mimeType: text("mime_type").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  durationMs: integer("duration_ms").notNull(),
  createdAt: text("created_at").notNull().default(sql`CURRENT_TIMESTAMP`),
  feedbackText: text("feedback_text").notNull().default(""),
  feedbackTagsJson: text("feedback_tags_json").notNull().default("[]"),
  drill: integer("drill", { mode: "boolean" }).notNull().default(false),
  reviewedAt: integer("reviewed_at"),
});

/** 見る: one hybrid comprehensible-input video (src/server/watch.ts). Published by the video pipeline over MCP
 *  (publish_video); the video file is `video_key` in MEDIA (video/<youtube_id>/…, not backed up, expires in R2). The
 *  watch columns (progress, completion, rating, saved_at) are the learner's, written by the web app. */
export const videos = sqliteTable(
  "videos",
  {
    id: text("id").primaryKey(), // ULID; kept when publish_video replaces the same youtube_id
    // hybrid: a real Japanese video (youtube_id is that video). summary: a narrated Japanese i+1 summary we made of the
    // source video youtube_id (title is our Japanese title, video_key our mp4). One of each per youtube_id.
    kind: text("kind", { enum: VIDEO_KINDS }).notNull().default("hybrid"),
    youtubeId: text("youtube_id").notNull(),
    sourceLang: text("source_lang").notNull().default("ja"), // language of the YouTube source: ja, en…
    sourceTitle: text("source_title"), // summary: the source video's own title
    sourceChannel: text("source_channel"), // summary: the source video's channel
    narrator: text("narrator"), // summary: the voice, e.g. gemini:Puck
    title: text("title").notNull(),
    channel: text("channel").notNull().default(""),
    durationS: real("duration_s").notNull(),
    domain: text("domain").notNull().default(""),
    coverage: real("coverage"), // % of tokens the learner knows, 0–100
    speed: text("speed").notNull().default(""), // a label: slow, natural, fast…
    speakers: integer("speakers"),
    difficulty: text("difficulty", { enum: VIDEO_DIFFICULTIES }).notNull(),
    videoKey: text("video_key").notNull(),
    thumbKey: text("thumb_key"),
    helpJson: text("help_json").notNull(), // HelpTrack, validated and sanitised on publish
    transcriptJson: text("transcript_json").notNull(), // Transcript
    status: text("status", { enum: VIDEO_STATUSES }).notNull().default("ready"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    positionS: real("position_s").notNull().default(0), // where the learner last was in the source video
    maxPositionS: real("max_position_s").notNull().default(0),
    watchedS: real("watched_s").notNull().default(0), // seconds of playback (source + help), summed from the client
    lastWatchedAt: integer("last_watched_at"),
    completedAt: integer("completed_at"),
    rating: text("rating", { enum: VIDEO_RATINGS }),
    ratedAt: integer("rated_at"), // the last change of rating or stars
    stars: integer("stars"), // how much the learner liked it, 1–5 (null: not rated); separate from the difficulty `rating`
    savedAt: integer("saved_at"), // the last Save that added cards
  },
  (t) => [uniqueIndex("videos_kind_youtube_id").on(t.kind, t.youtubeId), index("videos_created").on(t.createdAt), index("videos_kind_created").on(t.kind, t.createdAt)],
);

/** A staged card: a full create_note payload waiting for the learner's Save. Save turns it into a real note + card
 *  (`note_id`), at the front of the new queue. Rows from fulfilled mine requests are created already added. */
export const videoCards = sqliteTable(
  "video_cards",
  {
    id: text("id").primaryKey(),
    videoId: text("video_id").notNull(),
    position: integer("position").notNull(), // order in the video; Save queues them in this order
    cue: integer("cue"), // transcript cue index (★ in the transcript)
    wordForm: text("word_form").notNull(),
    payloadJson: text("payload_json").notNull(), // create_note fields (sanitised), without deck/queue_next
    state: text("state", { enum: VIDEO_CARD_STATES }).notNull(),
    source: text("source", { enum: ["publish", "mine"] }).notNull().default("publish"),
    noteId: text("note_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("video_cards_video").on(t.videoId, t.position), index("video_cards_updated").on(t.updatedAt)],
);

export const quizItems = sqliteTable(
  "quiz_items",
  {
    id: text("id").primaryKey(),
    videoId: text("video_id").notNull(),
    position: integer("position").notNull(),
    startS: real("start_s").notNull(),
    endS: real("end_s").notNull(),
    question: text("question").notNull(),
    reference: text("reference").notNull(),
    keyPointsJson: text("key_points_json").notNull().default("[]"),
    // English versions, shown under the Japanese in the quiz; null on items published before them (migration 0007).
    questionEn: text("question_en"),
    referenceEn: text("reference_en"),
    keyPointsEnJson: text("key_points_en_json"),
  },
  (t) => [index("quiz_items_video").on(t.videoId, t.position)],
);

/** The learner's typed answers. `id` is the client's ULID, so a retried POST is a no-op. The feedback columns are written
 *  later by the routine (set_quiz_feedback). */
export const quizAnswers = sqliteTable(
  "quiz_answers",
  {
    id: text("id").primaryKey(),
    quizItemId: text("quiz_item_id").notNull(),
    videoId: text("video_id").notNull(),
    answerText: text("answer_text").notNull(),
    selfRating: text("self_rating", { enum: QUIZ_SELF_RATINGS }).notNull(),
    answeredAt: integer("answered_at").notNull(),
    feedbackText: text("feedback_text"),
    feedbackAt: integer("feedback_at"),
  },
  (t) => [index("quiz_answers_item").on(t.quizItemId, t.answeredAt), index("quiz_answers_time").on(t.answeredAt)],
);

/** The learner tapped a transcript line with no staged card: the routine's next run makes it a card (fulfil_mine_request). */
export const mineRequests = sqliteTable(
  "mine_requests",
  {
    id: text("id").primaryKey(),
    videoId: text("video_id").notNull(),
    cue: integer("cue").notNull(),
    cueText: text("cue_text").notNull(),
    /** The word the learner tapped in the line's word card (Save there), or null for a whole-line ★ request. */
    word: text("word"),
    status: text("status", { enum: MINE_STATUSES }).notNull().default("pending"),
    videoCardId: text("video_card_id"),
    createdAt: integer("created_at").notNull(),
    fulfilledAt: integer("fulfilled_at"),
  },
  (t) => [uniqueIndex("mine_requests_cue").on(t.videoId, t.cue), index("mine_requests_status").on(t.status, t.createdAt)],
);

export const pitchDict = sqliteTable(
  "pitch_dict",
  {
    word: text("word").notNull(),
    reading: text("reading").notNull(), // hiragana; "" when the source has no reading (kana-only word)
    accentsJson: text("accents_json").notNull(), // e.g. [0] or [0,2]
    source: text("source", { enum: ["kanjium", "nhk", "wadoku"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.word, t.reading, t.source] }), index("pitch_reading").on(t.reading)],
);

export const sessions = sqliteTable("sessions", {
  id: text("id").primaryKey(),
  createdAt: integer("created_at").notNull(),
  expiresAt: integer("expires_at").notNull(),
});

export const loginAttempts = sqliteTable("login_attempts", {
  windowStart: integer("window_start").primaryKey(),
  count: integer("count").notNull(),
});

export const mcpLog = sqliteTable("mcp_log", {
  id: text("id").primaryKey(),
  at: integer("at").notNull(),
  tool: text("tool").notNull(),
  argsJson: text("args_json").notNull(),
  resultSummary: text("result_summary").notNull(),
});

/** 見る card coverage: one row per domain per day, recorded by the routine (record_card_coverage) from
 *  pipeline/watch/card-coverage.mjs: the median share of the domain's fixed caption corpus their cards cover (0–100), and
 *  the most-spoken words they have no card for. Recording a date again replaces that date's rows. History, never edited. */
export const cardCoverage = sqliteTable(
  "card_coverage",
  {
    date: text("date").notNull(), // YYYY-MM-DD, Japan time
    domain: text("domain").notNull(),
    coverage: real("coverage").notNull(),
    videos: integer("videos").notNull(),
    missingJson: text("missing_json").notNull().default("[]"), // [{word, count, videos}]
    recordedAt: integer("recorded_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.date, t.domain] })],
);

// 聴く (Listen). Books, tracks, sentences, words, progress, highlights, the explanation cache and shadowing takes came from
// the earlier audiobook app: same database, made by drizzle/0016_audiobooks.sql and read with raw SQL, so they
// are not declared here. A change to them is a hand-written migration. These tables are what Tango adds, keyed by their ids.

/** English for one transcript sentence, written by the agent over MCP (put_translations). `ja` is the sentence text it
 *  translated: a re-pushed or proofread transcript that changed the sentence makes it stale (list_untranslated). */
export const listenTranslations = sqliteTable(
  "listen_translations",
  {
    trackId: integer("track_id").notNull(),
    sentenceIndex: integer("sentence_index").notNull(),
    en: text("en").notNull(),
    ja: text("ja").notNull().default(""),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.trackId, t.sentenceIndex] })],
);

/** Extra metadata per audiobook: the cover image (R2 tango-media covers/<book_id>/<ulid>.<ext>), set_book_cover. */
export const listenBooks = sqliteTable("listen_books", {
  bookId: integer("book_id").primaryKey(),
  coverKey: text("cover_key"),
  coverType: text("cover_type"),
  coverBytes: integer("cover_bytes"),
  coverSource: text("cover_source").notNull().default(""), // the URL it was fetched from, or "upload"
  updatedAt: integer("updated_at").notNull(),
});

/** A highlight that became a Tango note: the export mark, kept on Tango's side. */
export const listenCards = sqliteTable(
  "listen_cards",
  {
    highlightId: integer("highlight_id").primaryKey(),
    noteId: text("note_id").notNull(),
    bookId: integer("book_id").notNull(),
    trackId: integer("track_id").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("listen_cards_note").on(t.noteId)],
);

/** A podcast the learner follows (or did). A show IS a row in `books` and an episode, once processed, one of its
 *  tracks, so the player, highlights, takes, downloads and the listening record treat both alike; this row holds what a
 *  book has no place for. src/server/listen/podcasts.ts. */
export const podcasts = sqliteTable("podcasts", {
  bookId: integer("book_id").primaryKey(),
  feedUrl: text("feed_url").notNull().unique(),
  followed: integer("followed", { mode: "boolean" }).notNull().default(true),
  /** Episodes published after this are processed by themselves; older ones only when the learner adds them. */
  followedAt: integer("followed_at").notNull(),
  checkedAt: integer("checked_at").notNull().default(0),
  /** Why the last check of the feed failed; null when it worked. */
  checkError: text("check_error"),
});

export const PODCAST_STATES = ["none", "queued", "processing", "ready", "failed"] as const;
/** Every episode in the show's feed. Only `ready` ones have a track (audio and transcript). */
export const podcastEpisodes = sqliteTable(
  "podcast_episodes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    bookId: integer("book_id").notNull(),
    guid: text("guid").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    audioUrl: text("audio_url").notNull(),
    publishedAt: integer("published_at").notNull(), // 0: the feed gives no date
    durationMs: integer("duration_ms").notNull().default(0), // 0: the feed gives none
    state: text("state", { enum: PODCAST_STATES }).notNull().default("none"),
    /** Queued by following the show, not by the learner's Add. */
    auto: integer("auto", { mode: "boolean" }).notNull().default(false),
    queuedAt: integer("queued_at"),
    startedAt: integer("started_at"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    trackId: integer("track_id"),
  },
  (t) => [uniqueIndex("podcast_episodes_guid").on(t.bookId, t.guid), index("podcast_episodes_date").on(t.bookId, t.publishedAt), index("podcast_episodes_state").on(t.state)],
);

/** Audio paid for, for the monthly limit: one row per started transcription, never removed with its episode. */
export const podcastUsage = sqliteTable(
  "podcast_usage",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    episodeId: integer("episode_id").notNull(),
    month: text("month").notNull(), // YYYY-MM, Japan time
    durationMs: integer("duration_ms").notNull(),
    startedAt: integer("started_at").notNull(),
  },
  (t) => [index("podcast_usage_month").on(t.month)],
);

/** Furigana of one track's sentences (a book chapter or an episode): [{i, ja, r: [[start, length, reading]]}]. `ja` is
 *  the sentence it was made from: a changed sentence shows none until it is made again. */
export const listenFurigana = sqliteTable("listen_furigana", {
  trackId: integer("track_id").primaryKey(),
  linesJson: text("lines_json").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

/** 見る: English and word tokens per transcript line (cue), written by the routine over MCP (put_video_lines) after
 *  finding the gaps (list_video_lines_missing). `ja` is the cue text they were made from: a republish that changes
 *  the line makes them stale (hidden in the player, listed again). A table, not a field in videos.transcript_json, so
 *  publish_video and these writes never overwrite each other. `tokens_json`: [{surface, reading?, base?, new?}]. */
export const videoLines = sqliteTable(
  "video_lines",
  {
    videoId: text("video_id").notNull(),
    cue: integer("cue").notNull(),
    en: text("en").notNull(),
    tokensJson: text("tokens_json").notNull().default("[]"),
    ja: text("ja").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.videoId, t.cue] })],
);

/** Paid AI answers, each paid once: the Watch line Explain and word card (src/server/watchAi.ts). The key is a sha256
 *  of the model, the prompt version and the content; Ask (free-form) is not cached. */
export const aiCache = sqliteTable("ai_cache", {
  key: text("key").primaryKey(),
  kind: text("kind").notNull(),
  model: text("model").notNull(),
  resultJson: text("result_json").notNull(),
  createdAt: integer("created_at").notNull(),
});

/** What the learner really heard (src/lib/heard.ts): one row per continuous stretch that played, written by the phone's
 *  heartbeats (POST /api/heard) and read by MCP `list_heard`. `synced_at` is the server's clock at the last write: an
 *  offline walk arrives hours after `started_at`. */
export const heardSpans = sqliteTable(
  "heard_spans",
  {
    id: text("id").primaryKey(),
    kind: text("kind", { enum: HEARD_KINDS }).notNull(),
    item: text("item").notNull(),
    part: text("part").notNull().default(""),
    fromMs: integer("from_ms").notNull(),
    toMs: integer("to_ms").notNull(),
    rate: real("rate").notNull(),
    startedAt: integer("started_at").notNull(),
    endedAt: integer("ended_at").notNull(),
    syncedAt: integer("synced_at").notNull(),
    /** Heard as passive listening: the passive_parts row. Null: active listening. */
    passivePart: integer("passive_part"),
  },
  (t) => [index("heard_spans_started").on(t.startedAt), index("heard_spans_synced").on(t.syncedAt), index("heard_spans_passive").on(t.passivePart)],
);

/** Passive listening: whole parts of 5 to 10 minutes of things the learner already heard (src/server/passive.ts). `item` and
 *  `part` as in heard_spans. Made once per chapter, episode or video, then only the repeats move. */
export const passiveParts = sqliteTable(
  "passive_parts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: HEARD_KINDS }).notNull(),
    item: text("item").notNull(),
    part: text("part").notNull().default(""),
    fromMs: integer("from_ms").notNull(),
    toMs: integer("to_ms").notNull(),
    repeats: integer("repeats").notNull().default(0),
    /** The first listen, then each repeat. */
    lastHeardAt: integer("last_heard_at").notNull(),
    dueAt: integer("due_at").notNull(),
    retiredAt: integer("retired_at"),
    /** Skipped: not played before this. */
    skippedUntil: integer("skipped_until"),
  },
  (t) => [uniqueIndex("passive_parts_place").on(t.kind, t.item, t.part, t.fromMs)],
);

/** Phones that get the daily reminder (src/server/reminder.ts). */
export const pushDevices = sqliteTable("push_devices", {
  endpoint: text("endpoint").primaryKey(),
  createdAt: integer("created_at").notNull(),
  /** The day (YYYY-MM-DD, Japan time) this phone last got it: never twice in one day. */
  sentDay: text("sent_day").notNull().default(""),
  lastOkAt: integer("last_ok_at"),
  lastError: text("last_error"),
});
