import type { FeedbackTag, RecordingStatus } from "./contract";
// 聴く (Listen): shapes shared by the Worker (src/server/listen/) and the SPA (web/src/listen/). Ported from the audiobook
// app's src/shared/types.ts, with Tango's additions: covers, translations, card links and
// known words. Ids are the integers of books, tracks and sentences; timestamps are UTC "YYYY-MM-DD HH:MM:SS" text.

import type { RubySpan } from "./ruby";

export const BOOK_SHELVES = ["listening", "unlistened", "listened", "library"] as const;
export type BookShelf = (typeof BOOK_SHELVES)[number];
export const SHELF_ORDER: readonly BookShelf[] = BOOK_SHELVES;

export const TRACK_STATUSES = ["pending", "uploading", "queued", "processing", "saving", "completed", "error"] as const;
export type TrackStatus = (typeof TRACK_STATUSES)[number];

/** The deck "＋ Make card" files new Listen cards into (created on first use). */
export const BOOKS_DECK_NAME = "Books · 聴く";

export interface Word {
  id: number;
  sentenceId: number | null;
  index: number;
  text: string;
  startMs: number;
  endMs: number;
  confidence: number | null;
  speaker: string | null;
}

export interface Sentence {
  id: number;
  index: number;
  text: string;
  startMs: number;
  endMs: number;
  speaker: string | null;
  words: Word[];
}

export interface Track {
  id: number;
  index: number;
  filename: string;
  title: string;
  durationMs: number;
  status: TrackStatus;
  wordCount: number;
  /** The mp3, for a download (0 when never recorded). */
  sizeBytes: number;
}

export interface BookListening {
  trackId: number;
  trackTitle: string;
  trackNumber: number;
  trackDurationMs: number;
  positionMs: number;
  updatedAt: string;
  listenedMs: number;
  fraction: number;
}

/** A podcast show is stored as a book and its processed episodes as tracks; `kind` tells the two apart on screen. */
export type BookKind = "book" | "podcast";

export interface BookSummary {
  id: number;
  kind: BookKind;
  slug: string;
  title: string;
  author: string | null;
  shelf: BookShelf;
  finishedAt: string | null;
  trackCount: number;
  completedCount: number;
  totalDurationMs: number;
  listening: BookListening | null;
  /** /m/covers/… when a cover was set (set_book_cover), else null: the SPA draws a gradient with the title. */
  coverUrl: string | null;
}

export interface Book {
  id: number;
  kind: BookKind;
  slug: string;
  title: string;
  author: string | null;
  shelf: BookShelf;
  finishedAt: string | null;
  tracks: Track[];
  coverUrl: string | null;
}

export interface Explanation {
  wordForm: string;
  reading: string;
  dictionaryForm: string;
  definitionEn: string;
  explanationJa: string;
  contextEn: string;
}

export interface ExplainResponse {
  explanation: Explanation;
  cached: boolean;
  durationMs: number;
  model: string;
}

/** A saved word as the transcript marks it. `noteId` is set once it became a Tango card. */
export interface HighlightMark {
  id: number;
  wordId: number | null;
  startMs: number;
  word: string;
  noteId: string | null;
}

export interface Highlight {
  id: number;
  bookId: number;
  bookSlug: string;
  bookTitle: string;
  trackId: number;
  trackIndex: number;
  trackTitle: string;
  wordId: number | null;
  sentenceId: number | null;
  word: string;
  sentence: string;
  wordStartMs: number;
  wordEndMs: number;
  sentenceStartMs: number;
  sentenceEndMs: number;
  explanation: Explanation;
  note: string | null;
  /** The mp3 path relative to the library folder on the learner's computer. */
  audioPath: string;
  /** Deep link into Tango's player. */
  url: string;
  /** The audiobook app's own mark (set by its MCP flow), as stored there. */
  exportedAt: string | null;
  /** The Tango note it became (Tango's listen_cards), else null. */
  noteId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HighlightInput {
  trackId: number;
  wordId: number | null;
  sentenceId: number | null;
  word: string;
  sentence: string;
  wordStartMs: number;
  wordEndMs: number;
  sentenceStartMs: number;
  sentenceEndMs: number;
  explanation: Explanation;
  note?: string | null;
}

export interface HighlightsResponse {
  highlights: Highlight[];
  total: number;
  books: { id: number; title: string; count: number }[];
}

export interface PlaybackProgress {
  bookId: number;
  trackId: number;
  positionMs: number;
  playbackRate: number;
  updatedAt: string;
}

export interface ShadowingRecording {
  id: string;
  bookId: number;
  bookTitle: string;
  trackId: number;
  trackTitle: string;
  sentenceStartMs: number;
  sentenceEndMs: number;
  sentenceText: string;
  speaker: string | null;
  takeNumber: number;
  mimeType: string;
  durationMs: number;
  sizeBytes: number;
  createdAt: string;
  audioUrl: string;
  status: RecordingStatus;
  feedbackText: string;
  feedbackTags: FeedbackTag[];
}

/** GET /api/listen/tracks/:id/transcript. `translations` maps sentence index → English; `known` lists the word texts
 *  of this track that are already a Tango note's word_form (not underlined as unknown); `furigana` maps sentence index →
 *  its readings, for the sentences that have them. */
export interface TranscriptResponse {
  trackId: number;
  sentences: Sentence[];
  highlights: HighlightMark[];
  translations: Record<number, string>;
  known: string[];
  furigana: Record<number, RubySpan[]>;
}

export interface MakeCardResult {
  highlightId: number;
  noteId: string;
  cardId: string | null;
  deckId: string | null;
  /** created: a new note; linked: a note with this word and reading already existed, so the highlight now points to it;
   *  already: this highlight had been made into a card before. */
  status: "created" | "linked" | "already";
  wordForm: string;
  hasAudio: boolean;
}

/** Recording helpers (moved from the earlier audiobook app's src/shared/recording.ts). */
const MIME_EXTENSIONS: Record<string, string> = { "audio/webm": "webm", "audio/mp4": "m4a", "audio/ogg": "ogg" };
export const baseAudioMimeType = (mimeType: string) => mimeType.split(";", 1)[0].trim().toLowerCase();
export function recordingExtension(mimeType: string) {
  const extension = MIME_EXTENSIONS[baseAudioMimeType(mimeType)];
  if (!extension) throw new Error("対応していない録音形式です");
  return extension;
}
export const shadowingRecordingDurationMs = (startMs: number, endMs: number) => Math.max(3_000, endMs - startMs + 1_500);
export const SUPPORTED_SHADOWING_MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"];

/** Contains a kanji: only such words get the "not in your cards" underline (particles and kana never do). */
export const hasKanji = (s: string) => /[㐀-鿿豈-﫿々]/.test(s);

/** The listened share: of the book, one long listen, or of the podcast episode they are in (moved from the earlier audiobook app's src/shared/board.ts listeningProgress). */
export function listeningProgress(p: { kind: BookKind; beforeMs: number; positionMs: number; trackDurationMs: number; totalDurationMs: number }) {
  if (p.kind === "podcast") p = { ...p, beforeMs: 0, totalDurationMs: p.trackDurationMs };
  const inTrack = Math.max(0, p.trackDurationMs > 0 ? Math.min(p.positionMs, p.trackDurationMs) : p.positionMs);
  const raw = Math.max(0, p.beforeMs) + inTrack;
  if (p.totalDurationMs <= 0) return { listenedMs: raw, fraction: 0 };
  const listenedMs = Math.min(raw, p.totalDurationMs);
  return { listenedMs, fraction: listenedMs / p.totalDurationMs };
}

/** Index of the sentence playing at `ms`: the last one that started at or before it (moved from transcript-following). */
export function sentenceAt(sentences: { startMs: number; endMs: number }[], ms: number): number {
  let lo = 0;
  let hi = sentences.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (sentences[mid].startMs <= ms) {
      found = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return found;
}

/** Index of the word playing at `ms` inside a sentence's words, or -1 between words. */
export function wordAt(words: { startMs: number; endMs: number }[], ms: number): number {
  for (let i = words.length - 1; i >= 0; i--) if (words[i].startMs <= ms) return ms <= Math.max(words[i].endMs, (words[i + 1]?.startMs ?? words[i].endMs)) ? i : -1;
  return -1;
}

/** The player's deep link. */
export const playerUrl = (bookId: number, trackId?: number, ms?: number) =>
  `/listen/book/${bookId}${trackId !== undefined ? `?track=${trackId}${ms !== undefined ? `&t=${ms}` : ""}` : ""}`;

// ---------- podcasts (src/server/listen/podcasts.ts) ----------

/** What one hour of audio costs: AssemblyAI with speaker labels ($0.21 + $0.02, assemblyai.com/pricing, January 2027). */
export const TRANSCRIBE_USD_PER_HOUR = 0.23;
/** English for an hour of speech with Claude Haiku 5.5, only when the learner turns English on. An estimate: about
 *  650 sentences an hour (two real episodes), some 40k tokens in and 20k out with the prompt, at $0.10 and $0.50 a million. */
export const ENGLISH_USD_PER_HOUR = 0.02;

export type EpisodeState = "none" | "queued" | "processing" | "ready" | "failed";
export interface PodcastEpisode {
  id: number;
  title: string;
  description: string;
  /** ms, 0 when the feed gives none. */
  publishedAt: number;
  durationMs: number;
  state: EpisodeState;
  /** Queued because the show is followed, not by the learner's Add. */
  auto: boolean;
  error: string | null;
  /** The track to play; null until ready. */
  trackId: number | null;
  positionMs: number | null;
}
export interface PodcastShow {
  /** Its book id: the player opens /listen/book/<id>. */
  id: number;
  title: string;
  author: string | null;
  coverUrl: string | null;
  feedUrl: string;
  followed: boolean;
  checkedAt: number;
  checkError: string | null;
  episodes: number;
  ready: number;
  waiting: number;
  latestAt: number;
  /** New audio in a usual month, from the last 90 days; null when the feed gives no lengths. */
  monthlyMs: number | null;
}
export interface PodcastUsage {
  /** YYYY-MM, Japan time. */
  month: string;
  capHours: number;
  usedMs: number;
  queued: number;
  queuedMs: number;
  usdPerHour: number;
  englishUsdPerHour: number;
}
export interface PodcastsResponse {
  shows: PodcastShow[];
  usage: PodcastUsage;
}
export interface ShowResponse {
  show: PodcastShow;
  usage: PodcastUsage;
  episodes: PodcastEpisode[];
  total: number;
  offset: number;
}

/** The page of one show. */
export const showUrl = (bookId: number) => `/listen/podcast/${bookId}`;
