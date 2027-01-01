// The HTTP API's shapes and value lists, shared by the Worker (which builds and validates them) and the SPA
// (which reads them). Change a shape here and both sides fail to compile until they agree.
import type { Grade } from "./fsrs";
import type { PitchData } from "./pitch";
import type { CardType } from "./scheduler";

export type { Grade };

export const BUTTON_MODES = ["pass_fail", "four"] as const;
export type ButtonMode = (typeof BUTTON_MODES)[number];
/** What plays when a card is turned over; the sentence already played on the front. */
export const REVEAL_AUDIO = ["explanation", "both", "none"] as const;
export type RevealAudio = (typeof REVEAL_AUDIO)[number];
export const DEFAULT_BUTTON_MODE: ButtonMode = "pass_fail";
export const DEFAULT_REVEAL_AUDIO: RevealAudio = "explanation";
/** GET /api/me `settings`. */
export type Settings = { buttonMode: ButtonMode; revealAudio: RevealAudio; testDb: boolean; offlineApp: boolean; passive: boolean; shadowDaily: boolean };

/** Media (note audio and pictures, recorded takes) is served at this path + its R2 key, to signed-in users only.
 *  wrangler.jsonc run_worker_first spells it out again ("/m/*"); change both together. */
export const MEDIA_PATH = "/m/";
export const mediaUrl = (key: string | null | undefined) => (key ? `${MEDIA_PATH}${key}` : null);

/** The stats page's periods in days; 0 is all history. */
export const STATS_PERIODS = [30, 91, 365, 0] as const;
export const DEFAULT_STATS_PERIOD = 91;

/** Daily session (the Decks home): the daily flashcard goal, and the session lengths offered (minutes). */
export const DAILY_GOAL_MIN = 20;
export const SESSION_LENGTHS = [10, 20, 30] as const;
export const DEFAULT_SESSION_MIN = 20;
/** Today's timed-session total: `ms` summed over every session started today (04:00 rollover), on any device. */
export type StudyToday = { ms: number; cards: number; goalMs: number };

export type DeckCounts = { new: number; learning: number; review: number };
/** `extraNew`: extra new cards added for today only (the + on a Decks row), already included in `counts.new`.
 *  `unseen`: new cards in the deck not yet studied (not on hold). `maxExtra`: the most `extraNew` can be before
 *  `counts.new` would pass `unseen`. */
export type Deck = { id: string; name: string; counts: DeckCounts; extraNew: number; unseen: number; maxExtra: number };
/** POST /api/decks/:id/extra-new: `add` to today's extra (clamped to `maxExtra`), or `set` it (0 = undo). */
export const EXTRA_NEW_STEPS = [5, 10, 20] as const;

export type NoteView = {
  id: string;
  version: number;
  wordForm: string;
  reading: string;
  sentenceHtml: string;
  explanationHtml: string;
  englishHtml: string;
  pitch: PitchData | null;
  pitchHtml: string;
  pictureUrl: string | null;
  pictureText: string;
  sentenceAudioUrl: string | null;
  explanationAudioUrl: string | null;
  sourceUrl: string;
  /** The learner's note to the sentence-mining skill; it clears the field once it has acted on it. */
  aiInstructions: string;
  tags: string[];
};

/** `dueAt` is set for learning cards, so the client can move one that has come due ahead of its buffer. */
export type QItem = { card: { id: string; version: number; type: CardType; dueAt: number | null }; note: NoteView; intervals: Record<"1" | "2" | "3" | "4", string> };
/** `wakeAt`: when the next learning card enters the learn-ahead window (and the queue would return it). */
/** `video`: the queue is limited to the cards saved from that 見る video (`total` of them in this deck, not held). */
export type Queue = { cards: QItem[]; counts: DeckCounts; nextLearningAt: number | null; wakeAt: number | null; serverNow: number; video?: { id: string; title: string; total: number } };
export type AnswerBody = { cardId: string; grade: Grade; reviewId: string; durationMs: number; version: number; deck: string; exclude: string[]; n: number; video?: string };
export type AnswerResponse = { ok: true; duplicate?: true; buried?: boolean; leech?: boolean; queue?: Queue };
export type UndoResponse = { cardId: string; deckId: string; reviewId?: string; queue?: Queue };

/** Shadow mode's pools. fresh: random sentences from cards the learner already knows (SHADOW_KNOWN_DAYS),
 *  never shadowed; revisit: sentences they kept a take of, back on the REVISIT_LADDER_DAYS schedule; mix: fresh with a due
 *  revisit in every third slot. */
export const SHADOW_POOLS = ["mix", "fresh", "revisit"] as const;
export type ShadowPool = (typeof SHADOW_POOLS)[number];
/** What a shadow card is: never kept before (fresh) or back on Revisit. */
export type ShadowKind = "fresh" | "revisit";
/** "Already known" for the Fresh pool: a review card whose interval is at least this many days. */
export const SHADOW_KNOWN_DAYS = 7;
/** Days until a kept sentence comes back on Revisit, by how many times it has been kept: 1, 4, 10, then every 30
 *  (4 or more: the last). A sentence whose latest reviewed take Claude flagged (drill) comes back the
 *  next day instead. */
export const REVISIT_LADDER_DAYS = [1, 4, 10, 30] as const;
/** The deck-based sources of the old per-deck shadow session (before Shadow mode). Old takes keep them. */
export const SHADOW_SOURCES = ["due", "failed", "flagged"] as const;
export type ShadowSource = (typeof SHADOW_SOURCES)[number];
/** Where a take was recorded: "review" (the reviewer's inline Shadow on a card's back), or, on older
 *  takes, the Shadow-mode session it came from: fresh or revisit, "note" (one note's round, opened from the Recordings
 *  page), or one of the old deck sources from before Shadow mode. */
export const RECORDING_SOURCES = [...SHADOW_SOURCES, "note", "fresh", "revisit", "review"] as const;
export type RecordingSource = (typeof RECORDING_SOURCES)[number];
/** A shadow mark: a skip with its reason, or "Got it" (graduated). Until `untilAt` the sentence is left out of every
 *  pool; null is forever. */
export const SHADOW_MARK_KINDS = ["not_now", "too_hard", "never", "bad_audio", "easy", "graduated"] as const;
export type ShadowMarkKind = (typeof SHADOW_MARK_KINDS)[number];
/** Days a mark keeps the sentence away (it comes back at that day's rollover); null: never comes back. */
export const SHADOW_MARK_DAYS: Record<ShadowMarkKind, number | null> = { not_now: 1, too_hard: 14, never: null, bad_audio: null, easy: null, graduated: null };
export type ShadowMark = { noteId: string; kind: ShadowMarkKind; untilAt: number | null; createdAt: number };
/** The native audio's playbackRate while shadowing. */
export const SHADOW_SPEEDS = [0.75, 0.85, 1] as const;
/** overlap: shadowed over the audio (headphones); repeat: after it. */
export const RECORDING_MODES = ["overlap", "repeat"] as const;
export const FEEDBACK_TAGS = ["pitch", "timing", "vowel", "devoicing", "missing-word"] as const;
export type FeedbackTag = (typeof FEEDBACK_TAGS)[number];
export type RecordingStatus = "not_reviewed" | "feedback" | "flagged";
/** `reviewed` covers feedback and flagged. */
export const RECORDING_FILTERS = ["all", "not_reviewed", "reviewed", "flagged"] as const;
export type RecordingFilter = (typeof RECORDING_FILTERS)[number];
/** What MediaRecorder produces: webm/opus (Chrome, Firefox, Android), mp4/aac (Safari), ogg/opus (older Firefox). */
export const RECORDING_EXT: Record<string, string> = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg" };
/** `audio/webm;codecs=opus` → `audio/webm`, the key of `RECORDING_EXT`. */
export const baseType = (contentType: string | null | undefined) => (contentType ?? "").split(";")[0].trim().toLowerCase();

/** A sentence's Revisit history, derived from its kept takes. `dueAt`: the rollover it is back on Revisit.
 *  `feedbackText` / `lastTakeUrl`: the latest kept take's Claude feedback ("" if not reviewed yet) and audio. */
export type ShadowHistory = { times: number; lastAt: number; dueAt: number; flagged: boolean; feedbackText: string; lastTakeUrl: string };
export type ShadowItem = { card: { id: string; deckId: string }; deckName: string; kind: ShadowKind; history: ShadowHistory | null; note: NoteView };
/** GET /api/shadow/queue. `counts`: fresh sentences left and revisits due now, in the deck asked for (or all). */
export type ShadowQueue = { cards: ShadowItem[]; counts: { fresh: number; revisit: number } };
/** One sentence on the Revisit page. */
export type RevisitItem = {
  noteId: string;
  card: { id: string; deckId: string };
  deckName: string;
  wordForm: string;
  reading: string;
  sentenceText: string;
  history: ShadowHistory | null;
  mark: ShadowMark | null;
};
/** GET /api/shadow/revisit: back today (due now), coming back (kept, not due yet), skipped (an active skip mark), and
 *  graduated ("Got it"). */
export type RevisitView = { due: RevisitItem[]; soon: RevisitItem[]; skipped: RevisitItem[]; graduated: RevisitItem[] };

export type RecordingView = {
  id: string;
  noteId: string;
  url: string;
  contentType: string;
  bytes: number;
  durationMs: number;
  take: number;
  speed: number;
  mode: (typeof RECORDING_MODES)[number];
  source: RecordingSource;
  createdAt: number;
  status: RecordingStatus;
  feedbackText: string;
  feedbackTags: FeedbackTag[];
  drill: boolean;
  reviewedAt: number | null;
};
/** GET /api/recordings items. */
export type RecordingListItem = RecordingView & { note: { wordForm: string; reading: string; sentenceText: string } };
/** GET /api/recordings/:id. */
export type RecordingDetail = { recording: RecordingView; note: NoteView | null; card: { id: string; deckId: string } | null; takes: RecordingView[] };

/** GET /api/takes: the Shadow page's one list, takes of cards and of books together, newest first. */
export const TAKE_FILTERS = ["all", "cards", "books", "not_reviewed", "flagged"] as const;
export type TakeFilter = (typeof TAKE_FILTERS)[number];
/** `word`, `reading` and `speed`: card takes. `from`: where a book take was made. */
export type ShadowTake = {
  kind: "card" | "book";
  id: string;
  at: number;
  take: number;
  durationMs: number;
  url: string;
  text: string;
  word: string;
  reading: string;
  speed: number | null;
  status: RecordingStatus | null;
  from: { title: string; podcast: boolean; bookId: number; trackId: number; startMs: number } | null;
};
export type TakesPage = { takes: ShadowTake[]; more: boolean };

// ---------- 見る (watch): hybrid comprehensible-input videos ----------
/** hybrid: a real Japanese YouTube video with an English help track. summary: a narrated Japanese i+1 summary we made of
 *  a (usually English) YouTube video; its youtube_id is that source video. */
export const VIDEO_KINDS = ["hybrid", "summary"] as const;
export type VideoKind = (typeof VIDEO_KINDS)[number];
export const VIDEO_STATUSES = ["ready", "archived"] as const;
export type VideoStatus = (typeof VIDEO_STATUSES)[number];
export const VIDEO_DIFFICULTIES = ["easy", "medium", "hard"] as const;
export type VideoDifficulty = (typeof VIDEO_DIFFICULTIES)[number];
export const VIDEO_RATINGS = ["too_easy", "just_right", "too_hard"] as const;
export type VideoRating = (typeof VIDEO_RATINGS)[number];
/** How much the learner liked a video, 1 (didn't) to 5 (loved it); null = not rated. Separate from the difficulty rating. */
export const VIDEO_STARS_MAX = 5;
/** staged: waiting for Save; added: a real note now; moved: Save moved the learner's existing new card for the word (note_id) to the
 *  front of the new queue (unsuspending it if it was suspended) and replaced that note's content with the video card's,
 *  instead of adding a note; skipped: left unticked at a Save; already_known: the learner has the word.
 *  A staged or skipped card with a note_id is "in the deck": that note's card is an unstudied new card, and Save moves it. */
export const VIDEO_CARD_STATES = ["staged", "added", "moved", "skipped", "already_known"] as const;
export type VideoCardState = (typeof VIDEO_CARD_STATES)[number];
/** Saved from the video: a new note (added) or the learner's existing new card moved forward (moved). */
export const isSavedCard = (state: VideoCardState) => state === "added" || state === "moved";
export const QUIZ_SELF_RATINGS = ["got_it", "partly", "missed"] as const;
export type QuizSelfRating = (typeof QUIZ_SELF_RATINGS)[number];
export const MINE_STATUSES = ["pending", "fulfilled", "have"] as const;
export type MineStatus = (typeof MINE_STATUSES)[number];
export const SEGMENT_KINDS = ["primer", "next", "catch", "replay", "recap"] as const;
export type SegmentKind = (typeof SEGMENT_KINDS)[number];
/** Help levels a segment can be shown at. The app has no level control any more: it always plays
 *  WATCH_HELP_LEVEL, so a segment shows when its `level` is ≤ 2. */
export const HELP_LEVELS = [3, 2, 0] as const;
/** R2 deletes a video's mp4 this many days after its upload: the lifecycle rule on `video/` in SETUP.md must
 *  use this number. */
export const VIDEO_RETENTION_DAYS = 30;
/** The feed stops showing a video (and list_videos marks it expired) one day before R2 deletes its file. */
export const VIDEO_SHOWN_MS = (VIDEO_RETENTION_DAYS - 1) * 86_400_000;
/** The most watched time one progress POST may add (the server clamps; the player sends at most this). */
export const PROGRESS_MAX_DELTA_S = 120;
export type HelpLevel = (typeof HELP_LEVELS)[number];
/** The one amount of help the app plays (what was 少し). */
export const WATCH_HELP_LEVEL: HelpLevel = 2;

export type HelpSegment = {
  id: string;
  kind: SegmentKind;
  /** Seconds in the source video where playback pauses and this segment shows. */
  at: number;
  level: 1 | 2 | 3;
  title: string;
  /** Sanitised on publish: b, br, ruby/rt/rp, span class="nw" only. */
  body_html: string;
  keywords: string[];
  image_key: string | null;
  narration_key: string | null;
  /** How long the segment shows when there is no narration (and the estimate for the feed's length with help). */
  duration_s: number;
  replay: { start: number; end: number; rate: number } | null;
};
export type HelpTrack = { segments: HelpSegment[] };
export type TranscriptCue = { i: number; start: number; end: number; text: string; speaker: string | null };
export type Transcript = { cues: TranscriptCue[] };
/** One word of a transcript line (put_video_lines): the text as spoken, its reading in hiragana (words with kanji),
 *  its dictionary form when different, and `new` when it is not in the learner's known words (furigana "new words only"). The
 *  surfaces of a line's tokens, joined, are the line's text. */
/** The longest transcript line (cue text) a 見る package may carry; line tokens are capped by it too (src/server/watchLines.ts). */
export const CUE_TEXT_MAX = 2000;
export type LineToken = { surface: string; reading?: string; base?: string; new?: boolean };
/** A cue as GET /api/videos/:id returns it: with its English and word tokens once the routine has written them; both
 *  null before that, or when the line changed since (stale). */
export type LineCue = TranscriptCue & { en: string | null; tokens: LineToken[] | null };
/** POST /api/videos/:id/lines/:cue/explain (Claude, cached per line). */
export type LineExplain = { translation: string; vocab: { word: string; reading: string; meaning: string }[]; note: string };
/** POST /api/videos/:id/lines/:cue/word (Claude, cached per word per line). */
export type WordExplain = { word: string; reading: string; base: string; meaning: string; note: string };
/** The AI endpoints' answer: the result, whether it came from the cache, and the model that wrote it. */
export type AiResult<T> = { result: T; cached: boolean; model: string };

/** Seconds a segment adds to the watch: a replay is its range at its rate, anything else its duration_s. */
export const segmentSeconds = (s: Pick<HelpSegment, "duration_s" | "replay">) => (s.replay ? (s.replay.end - s.replay.start) / s.replay.rate : s.duration_s);
/** The segments shown at a help level, in playback order. */
export const visibleSegments = (track: HelpTrack, level: number) => track.segments.filter((s) => level > 0 && s.level <= level).sort((a, b) => a.at - b.at);
/** Source length plus the help shown at `level`. */
export const lengthWithHelp = (durationS: number, track: HelpTrack, level: number) =>
  durationS + visibleSegments(track, level).reduce((t, s) => t + segmentSeconds(s), 0);

/** GET /api/videos items. */
export type VideoSummary = {
  id: string;
  kind: VideoKind;
  /** hybrid: the video itself; summary: the source video it summarises ("Watch original"). */
  youtubeId: string;
  /** Language of the YouTube source (ja, en…). */
  sourceLang: string;
  sourceTitle: string | null;
  sourceChannel: string | null;
  narrator: string | null;
  title: string;
  channel: string;
  durationS: number;
  domain: string;
  coverage: number | null;
  speed: string;
  speakers: number | null;
  difficulty: VideoDifficulty;
  thumbUrl: string | null;
  createdAt: number;
  /** Published since today's 04:00 JST rollover. */
  today: boolean;
  /** Seconds of help at each level (the feed shows original → with help). */
  helpS: Record<"3" | "2", number>;
  cardsReady: number;
  cardsAdded: number;
  positionS: number;
  maxPositionS: number;
  watchedS: number;
  completedAt: number | null;
  rating: VideoRating | null;
  stars: number | null;
  /** When the feed stops showing it: upload of its mp4 + VIDEO_SHOWN_MS (R2 deletes the file a day later). */
  expiresAt: number;
  expired: boolean;
};
export type VideoCardView = {
  id: string;
  position: number;
  cue: number | null;
  state: VideoCardState;
  noteId: string | null;
  wordForm: string;
  reading: string;
  sentenceHtml: string;
  pictureUrl: string | null;
  sentenceAudioUrl: string | null;
  /** An already_known card with no note_id whose matching note's card is suspended: ticking it restores that card
   *  (and updates the note in place). False everywhere else. */
  suspended: boolean;
};
export type QuizAnswerView = { id: string; answerText: string; selfRating: QuizSelfRating; answeredAt: number; feedbackText: string | null };
export type QuizItemView = {
  id: string;
  position: number;
  startS: number;
  endS: number;
  question: string;
  reference: string;
  keyPoints: string[];
  /** English versions (null / [] on items published without them), shown under the Japanese. */
  questionEn: string | null;
  referenceEn: string | null;
  keyPointsEn: string[];
  answer: QuizAnswerView | null;
};
/** `word`: the word picked in the player's word card (Save there), null for a whole-line request. */
export type MineRequestView = { id: string; cue: number; status: MineStatus; createdAt: number; word: string | null };
/** GET /api/videos/:id. */
export type VideoDetail = {
  video: VideoSummary & { videoUrl: string; savedAt: number | null };
  help: HelpTrack;
  transcript: { cues: LineCue[] };
  cards: VideoCardView[];
  quiz: QuizItemView[];
  mine: MineRequestView[];
  /** The deck saved cards go to (for "Review N now"). */
  deckId: string | null;
};
/** Watch Home's filter chips, applied by the server so they see every video, not just the first page. */
export type FeedFilter = "today" | "unwatched" | `domain:${string}`;
/** GET /api/videos[?kind=&filter=&cursor=]: the feed, newest first, a page at a time. `facets` count over every video of
 *  the kind (ignoring the filter and the page): videos published today, and the domains present, newest first. */
export type FeedResponse = { videos: VideoSummary[]; next: string | null; facets: { today: number; domains: string[] } };
/** GET /api/videos/history[?cursor=]: watched videos, the latest completion first; `next` is the cursor for the next
 *  page, null on the last. */
export type WatchHistoryResponse = { videos: VideoSummary[]; next: string | null };
/** GET /api/videos/saved[?cursor=]: cards added from videos, grouped by video (each group whole), the latest Save
 *  first; paged by group like the history. */
export type SavedCardsGroup = { video: Pick<VideoSummary, "id" | "kind" | "title" | "channel" | "durationS" | "thumbUrl" | "expired" | "sourceLang" | "sourceTitle">; savedAt: number; cards: VideoCardView[] };
export type SavedCardsResponse = { groups: SavedCardsGroup[]; next: string | null };
/** POST /api/videos/:id/save. `added`: notes this request created (cardId is the new review card); `moved`: existing
 *  new cards (suspended ones included) this request moved to the front, their note's content replaced by the video
 *  card's; `updated`: ticked already_known cards that replaced the content of the learner's existing (studied) note instead of
 *  adding one, its scheduling kept; `restored`: video card ids among moved and updated whose existing card was
 *  suspended and is not any more; `alreadyAdded`: ticked ids another request (or an earlier Save) already saved;
 *  `known`: ticked "in the deck" ids whose card was studied since publish, so nothing was moved (they are
 *  already_known now). */
export type SaveResponse = {
  added: { cardId: string; noteId: string; newPosition: number; videoCardId: string }[];
  moved: { cardId: string; noteId: string; newPosition: number }[];
  updated: { videoCardId: string; noteId: string; cardId: string | null }[];
  restored: string[];
  alreadyAdded: string[];
  known: string[];
  skipped: number;
  deckId: string;
  cards: VideoCardView[];
};

/** GET /api/shadow/today: the day's ten with the coach's note and the last recordings before today. */
export type ShadowTodayItem = {
  id: number; position: number; kind: "card" | "book" | "video"; why: "again" | "new"; reason: string;
  /** What this sentence practises; items with the same words are shown under one heading. Null: none given. */
  focus: string | null;
  pickedBy: "agent" | "tango"; carried: number; done: boolean; text: string; source: string;
  noteId?: string | null; cardId?: string; nativeAudioUrl?: string | null; lastTakeUrl?: string | null; timesKept?: number;
  trackId?: number | null; sentenceId?: number | null; videoId?: string | null; cue?: number | null;
  startMs?: number; endMs?: number; audioUrl?: string; soundUrl?: string | null;
};
/** A take from the last day they recorded, with its own feedback. */
export type ShadowTodayTake = {
  kind: "card" | "book"; id: string; text: string; url: string; at: number; take: number; status: RecordingStatus; feedback: string;
  /** The speaker's own sound: a whole file, or startMs to endMs of a chapter. Null when the card has none any more. */
  native: { url: string; startMs?: number; endMs?: number } | null;
};
export type ShadowToday = {
  day: number;
  items: ShadowTodayItem[];
  /** The coach's note for this day; null until it is written. */
  note: string | null;
  /** The takes of the last day with any in the seven days before today, oldest first; `daysAgo` 1 is yesterday. */
  last: { daysAgo: number; takes: ShadowTodayTake[] } | null;
};
