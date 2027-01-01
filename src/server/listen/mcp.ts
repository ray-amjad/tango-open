// 聴く (Listen) tools on Tango's MCP endpoint (src/server/mcp.ts spreads these in). The read tools are the audiobook
// app's (same semantics); so are the ingest tools (create_book, add_chapters, confirm_chapters, put_transcript,
// set_track_status, update_book, delete_book: ./ingest.ts, shared with the /api/admin routes). The rest are Listen's own:
// translations, covers and making a card from a highlight.
import { TZ_NAME } from "@/lib/time";
import { z } from "zod";
import { PODCAST_STATES } from "@/db/schema";
import { BOOK_SHELVES } from "@/lib/listen";
import type { Db } from "../env";
import { HttpError } from "../errors";
import { getAdminTrack, getTranscript, listBookTracks, listManagedBooks, podcastIds, recentListening, resolveBook, searchTranscripts, translationsOf } from "./books";
import { makeCardFromHighlight } from "./cards";
import { MAX_COVER_BYTES, setBookCover } from "./covers";
import {
  addChapters, addChaptersShape, confirmChapters, confirmChaptersShape, createBook, createBookShape, deleteBook, deleteBookShape, putTranscript,
  setTrackStatus, trackStatusShape, transcriptShape, updateBook, updateBookShape,
} from "./ingest";
import { MAX_UPLOAD_BYTES, uploadBase } from "./uploads";
import { listMissingFurigana, putFurigana } from "./furigana";
import { listHighlights } from "./highlights";
import { checkPodcasts, failEpisode, finishEpisode, followLink, listPodcasts, queueEpisode, setCap, setFollowed, showView, startEpisode, unqueueEpisode } from "./podcasts";
import { listUntranslated, MAX_TRANSLATIONS, putTranslations } from "./translations";

export const LISTEN_INSTRUCTIONS = `聴く (Listen): the learner's Japanese audiobooks, played in Tango's Listen tab. Books (list_books; shelf listening,
unlistened, listened, library) have tracks (one mp3 per chapter, get_book) whose transcripts are sentences of words (get_transcript; times in ms,
sentence indexes 0-based). Highlights are words the learner saved while listening (list_highlights); make_card_from_highlight turns one into a
Tango card in the "Books · 聴く" deck with its sentence audio. Translations: list_untranslated (a book or a track) gives the sentences with
no English, with their Japanese → put_translations (track_id + [{index, en}], natural English, one sentence each) → the learner sees them on a
double tap. Covers: set_book_cover with an image_url (or image_base64).
Adding a book: create_book → add_chapters (one entry per mp3: filename, title, duration_ms, size_bytes) → PUT each file's bytes to its
upload_url with exactly the returned headers before expires_at (1 hour; chapters returned with uploaded: true have no upload_url) →
confirm_chapters (a track becomes playable once R2 holds its object at size_bytes; missing ones are listed: upload again, confirm again)
→ put_transcript per track (set_track_status while a transcription runs elsewhere). delete_book removes every row and R2 object of a
book and cannot be undone.
Podcasts, in the same player: a show is stored as a book (its id works in get_book, list_highlights, search_transcripts) and a ready episode as one
of its tracks (track_id: get_transcript, put_translations). list_podcasts, list_podcast_episodes, follow_podcast (a pasted link), queue_podcast_episode for
an older episode. New episodes of followed shows are queued by themselves; the daily run (pipeline/podcast/run.mjs in the tango repo) processes the queue
within the monthly limit of hours. check_podcasts, start_, finish_ and fail_podcast_episode belong to that run.`;

const intId = z.number().int().positive();
const bookRef = z.union([intId, z.string().trim().min(1).max(255)]).describe("Book id, or its slug (folder name).");
const limit = (def: number, max: number) => z.number().int().min(1).max(max).default(def);
const offset = z.number().int().min(0).default(0);
// highlights.created_at is UTC `YYYY-MM-DD HH:MM:SS` text, so `since` is normalised to that before comparing.
const since = z
  .string()
  .max(40)
  .transform((v, ctx) => {
    const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00Z` : v);
    if (Number.isNaN(t)) {
      ctx.addIssue({ code: "custom", message: "use an ISO date or time, e.g. 2026-10-01 or 2026-10-01T09:00:00+09:00" });
      return z.NEVER;
    }
    return new Date(t).toISOString().slice(0, 19).replace("T", " ");
  })
  .describe("Only highlights saved at or after this ISO date/time (a bare date is UTC midnight).");

export const LISTEN_SHAPES = {
  list_books: { shelf: z.enum(BOOK_SHELVES).optional().describe("Only books on this shelf.") },
  get_book: { book: bookRef },
  get_transcript: {
    track_id: intId.describe("Track id (from get_book)."),
    from_ms: z.number().int().min(0).optional().describe("Only sentences that end after this time."),
    to_ms: z.number().int().min(0).optional().describe("Only sentences that start before this time."),
    from_sentence: z.number().int().min(0).optional().describe("First sentence index (0-based, inclusive)."),
    to_sentence: z.number().int().min(0).optional().describe("Last sentence index (inclusive)."),
    include_words: z.boolean().default(false).describe("Also return each sentence's words with their times and ids."),
    limit: limit(200, 1000),
    offset,
  },
  search_transcripts: {
    query: z.string().trim().min(1).max(200).describe("Substring to find in sentence text, e.g. 謎解き."),
    book: bookRef.optional(),
    limit: limit(50, 500),
    offset,
  },
  recent_listening: { limit: limit(20, 100) },
  list_highlights: {
    book: bookRef.optional(),
    since: since.optional(),
    query: z.string().trim().max(200).optional().describe("Substring over word, sentence, note, reading, dictionary form and English definition."),
    exported: z.boolean().optional().describe("true: only highlights already made into cards; false: only those not yet."),
    limit: limit(50, 500),
    offset,
  },
  list_untranslated: {
    book: bookRef.optional().describe("Every available chapter of this book. Give book or track_id."),
    track_id: intId.optional().describe("One chapter."),
    limit: limit(200, 1000).describe("At most this many sentences listed in total (counts stay complete)."),
  },
  put_translations: {
    track_id: intId,
    translations: z
      .array(z.object({ index: z.number().int().min(0).describe("Sentence index (0-based)."), en: z.string().trim().min(1).max(2000).describe("Natural English for that one sentence.") }))
      .min(1)
      .max(MAX_TRANSLATIONS)
      .describe(`Up to ${MAX_TRANSLATIONS} sentences; an index already translated is replaced.`),
  },
  set_book_cover: {
    book: bookRef,
    image_url: z.string().url().max(2000).optional().describe("A public http(s) image URL; the Worker fetches it."),
    image_base64: z.string().max(Math.ceil((MAX_COVER_BYTES * 4) / 3) + 100).optional().describe("The image bytes, base64 (a data: prefix is fine)."),
  },
  make_card_from_highlight: { id: intId.describe("Highlight id (from list_highlights).") },
  create_book: createBookShape,
  update_book: { book_id: intId, ...updateBookShape },
  delete_book: { book_id: intId, ...deleteBookShape },
  add_chapters: { book_id: intId, ...addChaptersShape },
  confirm_chapters: { book_id: intId, ...confirmChaptersShape },
  put_transcript: { track_id: intId, ...transcriptShape },
  set_track_status: { track_id: intId, ...trackStatusShape },
  list_podcasts: {},
  list_podcast_episodes: {
    show_id: intId.describe("From list_podcasts."),
    query: z.string().trim().max(200).optional().describe("Substring of the title or description."),
    state: z.enum(PODCAST_STATES).optional(),
    limit: limit(50, 200),
    offset,
  },
  follow_podcast: { link: z.string().trim().min(1).max(2000).describe("The show's Apple Podcasts or Spotify link, or its RSS address.") },
  set_podcast_followed: { show_id: intId, followed: z.boolean() },
  queue_podcast_episode: { episode_id: intId, cancel: z.boolean().default(false).describe("true: take it out of the queue again.") },
  set_podcast_limit: { hours: z.number().min(0).max(500).describe(`Hours of audio a calendar month (${TZ_NAME}). 0 stops processing.`) },
  check_podcasts: {},
  start_podcast_episode: {
    episode_id: intId,
    duration_ms: z.number().int().positive().max(24 * 3_600_000).describe("Measured from the downloaded audio, not the feed's figure."),
    size_bytes: z.number().int().positive().max(MAX_UPLOAD_BYTES).describe("Of the mp3 that will be uploaded."),
  },
  finish_podcast_episode: { episode_id: intId, transcript_key: z.string().max(200) },
  fail_podcast_episode: {
    episode_id: intId,
    error: z.string().trim().min(1).max(500).describe("In plain words: the learner sees it."),
    spent: z.boolean().default(true).describe("false when no transcription was paid for: its hours go back to the month."),
  },
  list_missing_furigana: { track_id: intId.optional(), limit: limit(100, 1000) },
  put_furigana: {
    track_id: intId,
    sentences: z
      .array(z.object({ index: z.number().int().min(0), words: z.array(z.object({ text: z.string().min(1), reading: z.string().max(200).optional().describe("Hiragana, for words with kanji.") })).min(1) }))
      .max(1000)
      .describe("Each sentence's words in order; together they spell the stored sentence exactly."),
  },
} as const;

type Name = keyof typeof LISTEN_SHAPES;

export const LISTEN_DESCRIPTIONS: Record<Name, string> = {
  list_books:
    "聴く: every audiobook (podcasts: list_podcasts) with shelf, finished_at, availability, track/uploaded/transcribed counts (completed_count of track_count) and the latest listening position (progress), by id.",
  get_book: "聴く: one audiobook with all its tracks (chapters) in order: status, duration, size, word count, uploaded/available flags.",
  get_transcript:
    "聴く: sentences of one track in order (index, text, start/end ms, speaker, and en when translated), optionally narrowed to a time window (from_ms/to_ms) or sentence index range, " +
    "paged with limit/offset (next_offset is set when more remain). Words only with include_words.",
  search_transcripts: "聴く: find sentences containing a substring across all audiobook transcripts (or one book): book, track, sentence index/text, times and a player link.",
  recent_listening: "聴く: the latest saved listening position per book, most recent first: track, position, playback rate, when.",
  list_highlights:
    "聴く: words the learner saved while listening, newest first: word, sentence, the explanation they saw (reading, dictionaryForm, definitionEn, explanationJa, contextEn), book/track, " +
    "word and sentence ms, noteId once made into a Tango card. Filter by book, since, query, exported. Also the total and a per-book count.",
  list_untranslated:
    "聴く: for a book (or one track), per chapter how many sentences have English, and the ones that don't (missing, with their Japanese) or whose Japanese changed since (stale). " +
    "Translate those and send them with put_translations.",
  put_translations:
    "聴く: save English for sentences of one track (upsert by sentence index). Every index must exist in the transcript. The learner sees them by double-tapping a sentence in the player.",
  set_book_cover:
    `聴く: set a book's cover from image_url (fetched by the Worker) or image_base64. JPEG, PNG, WebP, GIF or AVIF (checked from the bytes), at most ${MAX_COVER_BYTES / 1024 / 1024} MB. Replaces an older cover.`,
  make_card_from_highlight:
    "聴く: turn a highlight into a Tango card now (deck \"Books · 聴く\", end of its new queue): word_form and reading of the dictionary form (or both as the word appears in the sentence when the dictionary reading cannot be derived), the sentence with the word in bold, " +
    "the Japanese explanation, English, and the sentence's audio cut from the chapter. If a note with that word and reading exists, the highlight is linked to it instead (status linked). Idempotent.",
  create_book:
    "聴く: step 1 of adding a book: create it by slug (the folder name; R2 prefix audio/<slug>/). Fails if the slug exists: use update_book. " +
    "audio_path (local folder) defaults to audiobooks/<shelf>/<slug>.",
  update_book: "聴く: change a book's title, author, shelf, finished_at or audio_path; omitted fields stay, null clears author/finished_at. " +
    `Moving a book to listened without finished_at stamps today (${TZ_NAME}); moving it out clears the date; only listened books take a finished_at.`,
  delete_book:
    "聴く: permanently delete a book: every R2 object under audio/<slug>/ and its shadowing takes, then its tracks, transcripts, progress, highlights and recordings " +
    "(and Tango's cover, translations and highlight links for it; Tango notes made from its highlights stay). Requires confirm: true. Safe to repeat after a partial failure.",
  add_chapters:
    `聴く: step 2: register mp3 chapters (upserted by filename; max ${MAX_UPLOAD_BYTES / 1024 / 1024} MB each). Returns per chapter {track_id, key, uploaded, upload_url, ` +
    "method: PUT, headers, expires_at}. PUT the raw mp3 bytes to upload_url with exactly those headers (Content-Length = size_bytes) within the hour; " +
    "uploaded: true means R2 already has it at that size (no upload_url; send a different size_bytes to replace it). New or changed tracks stay hidden until confirm_chapters. Never touches status or transcripts.",
  confirm_chapters:
    "聴く: step 3: check R2 for each uploaded chapter (default: every unconfirmed track of the book). Present at size_bytes → uploaded and playable; " +
    "the rest come back in missing with a reason.",
  put_transcript:
    "聴く: replace a track's transcript (sentences with words, times in ms) in one atomic write and mark it completed. Words should already be " +
    "split into words; a sentence sent with no words is segmented on the server with timing interpolated per character. " +
    "Sentence text must be non-empty, end_ms >= start_ms for sentences and words, and each word inside its sentence's span.",
  set_track_status: "聴く: set a track's transcription status (pending, uploading, queued, processing, saving, completed, error) with an optional error and AssemblyAI transcript id.",
  list_podcasts:
    "聴く: every podcast show the learner follows or followed (id = its book id, episode counts, ready, waiting, monthlyMs = new audio in a usual month, checkError when its feed fails), " +
    "and usage: this month's processed hours, the monthly limit, what is queued, and the price per hour.",
  list_podcast_episodes:
    "聴く: a show's episodes, newest first: id, title, date, length and state (none = not processed, queued, processing, ready with trackId, failed with error). Paged with limit/offset (total).",
  follow_podcast:
    "聴く: follow a podcast from a link. New episodes are then processed by the daily run; older ones only when queued (queue_podcast_episode). A show with no public feed is refused, saying so. When Apple is not answering Tango, ask it yourself (itunes.apple.com/lookup?id=<the id in the link>, or /search?media=podcast&term=<name> for a Spotify show) and pass the feedUrl it gives. Only when the learner asked for the show.",
  set_podcast_followed: "聴く: stop following a show (ready episodes stay, its automatically queued ones leave the queue) or follow it again.",
  queue_podcast_episode: "聴く: queue one episode, an old one or a failed one again, for the next daily run; cancel: true takes it out. Counts toward the monthly limit once processed.",
  set_podcast_limit: "聴く: the monthly limit on processed podcast audio, in hours. It guards the learner's money: change it only when they say so.",
  check_podcasts:
    "聴く: the daily run's step 1: reads every followed feed, queues new episodes, returns the queue (oldest first, with audio_url), per-show feed errors and usage.",
  start_podcast_episode:
    "聴く: step 2, BEFORE paying for a transcription: claims a queued episode and counts its hours. started: false with reason monthly_limit or not_queued means leave it. Otherwise PUT the mp3 to upload_url with the headers, " +
    "transcribe that same mp3, then upload the transcript JSON with create_upload_urls (application/json, youtube_id = package_id).",
  finish_podcast_episode:
    "聴く: step 3: the uploaded transcript {sentences: [{text, start_ms, end_ms, speaker?, words: [{text, start_ms, end_ms, reading?}]}]} is checked and stored with its furigana, and the episode appears in Listen.",
  fail_podcast_episode: "聴く: report a step that failed. The next run tries again, three times in all; then the learner sees the error with a Retry.",
  list_missing_furigana:
    "聴く: without track_id, the book chapters and episodes whose sentences lack furigana (tracks_left counts all); with it, that track's sentences without furigana.",
  put_furigana: "聴く: save the readings of a track's sentences (upsert by sentence index). From pipeline/podcast/furigana.mjs.",
};

/** false: read; true: write; "destructive": a write that removes or replaces data (the earlier audiobook app's annotations). */
export const LISTEN_WRITE: Record<Name, boolean | "destructive"> = {
  list_books: false, get_book: false, get_transcript: false, search_transcripts: false, recent_listening: false, list_highlights: false,
  list_untranslated: false, put_translations: true, set_book_cover: true, make_card_from_highlight: true,
  create_book: true, update_book: true, delete_book: "destructive", add_chapters: true, confirm_chapters: true, put_transcript: "destructive", set_track_status: true,
  list_podcasts: false, list_podcast_episodes: false, follow_podcast: true, set_podcast_followed: true, queue_podcast_episode: true, set_podcast_limit: true,
  check_podcasts: true, start_podcast_episode: true, finish_podcast_episode: true, fail_podcast_episode: true, list_missing_furigana: false, put_furigana: true,
};

const found = <T>(v: T | null, what: string): T => {
  if (v === null) throw new HttpError(404, `No ${what}`);
  return v;
};

async function bookOf(ref: number | string) {
  const book = await resolveBook(ref);
  if (!book) throw new HttpError(404, `No book ${JSON.stringify(ref)}; list_books shows ids and slugs`);
  return book;
}

type Args<K extends Name> = z.output<z.ZodObject<(typeof LISTEN_SHAPES)[K]>>;

/** `origin` is the MCP request's (signed upload URLs point at this Worker). */
export const LISTEN_HANDLERS: { [K in Name]: (a: Args<K>, d: Db, origin?: string) => Promise<unknown> } = {
  async list_books(a, d) {
    const [books, recent, shows] = await Promise.all([listManagedBooks(), recentListening(1000), podcastIds(d)]);
    const progress = new Map(recent.map((r) => [r.bookId, r]));
    return {
      books: books
        .filter((b) => !shows.has(b.id) && (!a.shelf || b.shelf === a.shelf))
        .map((b) => {
          const p = progress.get(b.id);
          return { ...b, progress: p ? { track_id: p.trackId, track_index: p.trackIndex, track_title: p.trackTitle, position_ms: p.positionMs, updated_at: p.updatedAt } : null };
        }),
    };
  },

  async get_book(a) {
    const book = await bookOf(a.book);
    return { book, tracks: await listBookTracks(book.id) };
  },

  async get_transcript(a, d) {
    const [track, transcript, en] = await Promise.all([getAdminTrack(a.track_id), getTranscript(a.track_id), translationsOf(d, a.track_id)]);
    if (!track || !transcript) throw new HttpError(404, `No track ${a.track_id}`);
    const picked = transcript.sentences.filter(
      (s) =>
        (a.from_ms === undefined || s.endMs > a.from_ms) &&
        (a.to_ms === undefined || s.startMs < a.to_ms) &&
        (a.from_sentence === undefined || s.index >= a.from_sentence) &&
        (a.to_sentence === undefined || s.index <= a.to_sentence),
    );
    const page = picked.slice(a.offset, a.offset + a.limit).map((s) => (en[s.index] ? { ...s, en: en[s.index] } : s));
    const end = a.offset + page.length;
    return {
      track,
      total: picked.length,
      offset: a.offset,
      next_offset: end < picked.length ? end : null,
      sentences: a.include_words ? page : page.map(({ words: _words, ...s }) => s),
    };
  },

  async search_transcripts(a) {
    const bookId = a.book === undefined ? undefined : (await bookOf(a.book)).id;
    const r = await searchTranscripts({ q: a.query, bookId, limit: a.limit, offset: a.offset });
    return { total: r.total, offset: a.offset, matches: r.matches };
  },

  recent_listening: async (a) => ({ recent: await recentListening(a.limit) }),

  async list_highlights(a, d) {
    const bookId = a.book === undefined ? undefined : (await bookOf(a.book)).id;
    const r = await listHighlights(d, { bookId, since: a.since, q: a.query, exported: a.exported, limit: a.limit, offset: a.offset });
    return { total: r.total, offset: a.offset, count: r.highlights.length, highlights: r.highlights, books: r.books };
  },

  async list_untranslated(a, d) {
    if ((a.book === undefined) === (a.track_id === undefined)) throw new HttpError(400, "Give book or track_id (one of them)");
    const bookId = a.book === undefined ? undefined : (await bookOf(a.book)).id;
    return listUntranslated(d, { bookId, trackId: a.track_id, limit: a.limit });
  },

  put_translations: (a, d) => putTranslations(d, a.track_id, a.translations),

  async set_book_cover(a, d) {
    const book = await bookOf(a.book);
    return setBookCover(d, book.id, { imageUrl: a.image_url, imageBase64: a.image_base64 });
  },

  make_card_from_highlight: (a, d) => makeCardFromHighlight(d, a.id),

  // Book ingest: the same functions as the /api/admin routes.
  create_book: async (a, d) => ({ book: await createBook(d, a) }),
  update_book: async ({ book_id, ...a }) => ({ book: await updateBook(book_id, a) }),
  delete_book: ({ book_id }, d) => deleteBook(d, book_id),
  async add_chapters({ book_id, chapters }, _d, origin) {
    if (!origin) throw new Error("add_chapters needs the request origin for its upload URLs");
    return addChapters(book_id, chapters, uploadBase(origin));
  },
  confirm_chapters: ({ book_id, track_ids }) => confirmChapters(book_id, track_ids),
  put_transcript: async ({ track_id, ...a }) => found(await putTranscript(track_id, a), `track ${track_id}`),
  set_track_status: async ({ track_id, ...a }) => ({ track: found(await setTrackStatus(track_id, a), `track ${track_id}`) }),

  list_podcasts: (_a, d) => listPodcasts(d),
  list_podcast_episodes: (a, d) => showView(d, a.show_id, { q: a.query, state: a.state, limit: a.limit, offset: a.offset }),
  follow_podcast: (a, d) => followLink(d, a.link),
  set_podcast_followed: (a, d) => setFollowed(d, a.show_id, a.followed),
  queue_podcast_episode: (a, d) => (a.cancel ? unqueueEpisode(d, a.episode_id) : queueEpisode(d, a.episode_id)),
  set_podcast_limit: (a, d) => setCap(d, a.hours),
  check_podcasts: (_a, d) => checkPodcasts(d),
  start_podcast_episode: (a, d, origin) => startEpisode(d, a, uploadBase(origin ?? "")),
  finish_podcast_episode: (a, d) => finishEpisode(d, a),
  fail_podcast_episode: (a, d) => failEpisode(d, a),
  list_missing_furigana: (a, d) => listMissingFurigana(d, a),
  put_furigana: (a, d) => putFurigana(d, a.track_id, a.sentences),
};
