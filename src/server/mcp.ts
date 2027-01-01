import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { ulid } from "ulid";
import { z } from "zod";
import { asc, eq } from "drizzle-orm";
import { cards, mcpLog, videoCards } from "@/db/schema";
import { FEEDBACK_TAGS, MEDIA_PATH, RECORDING_FILTERS, SHADOW_MARK_KINDS, VIDEO_KINDS, VIDEO_RETENTION_DAYS, type FeedbackTag, type RecordingFilter, type ShadowMarkKind, type VideoKind, type VideoSummary } from "@/lib/contract";
import { patternOf, type PitchData } from "@/lib/pitch";
import { dateOfDay, dayNumber, localMidnightMs, TZ_NAME } from "@/lib/time";
import { weakestFirst } from "@/lib/domains";
import { HEARD_KINDS, type HeardKind } from "@/lib/heard";
import { listHeard } from "./heard";
import { errorMessage, HttpError } from "./errors";
import { applyBatch, exportSnapshot, setFlag } from "./bulk";
import { failCards, type FailCursor, forgetCards, moveCards, repositionNewCards, setDue, suspendCards, unsuspendCards, type CardSelector } from "./cards";
import type { Db } from "./env";
import type { NoteRow } from "./sql";
import { createUploadUrls, MAX_MEDIA_BYTES, presignGet, UPLOAD_CONTENT_TYPES, UPLOAD_TTL_TEXT, YOUTUBE_ID, type UploadFile } from "./media";
import { archiveVideo, fulfilMineRequest, updateVideoCards, listVideos, parsePublish, publishVideo, publishVideoFromPackage, PublishShape, setQuizFeedback, videoDetail, videoRow, watchActivity } from "./watch";
import { keptSounds } from "./videoSound";
import { fieldShape, id, pitch, tag } from "./shapes";
import { createNote, ensureDeck, lookupPitch, noteWithCard, resolveDeck, searchNotes, softDeleteNote, updateNote } from "./notes";
import { deleteRecording, listRecordings, plainText, recordingDetail, saveFeedback, statusOf, type RecordingRow } from "./recordings";
import { domainScores, recordCardCoverage, type CardCoverageInput } from "./domains";
import { listMarks } from "./shadow";
import { getDay, setDay, type DayInput } from "./shadowDay";
import { raw } from "./sql";
import { ListMissingShape, listVideoLinesMissing, MAX_LINES_PER_PUT, PutLinesShape, putVideoLines } from "./watchLines";
import { getStats } from "./stats";
import { generateExplanationAudio, MAX_TTS_NOTES, TARGET_MORAE_PER_SEC, TTS_MODEL, TTS_TAG, TTS_VOICE } from "./tts";
import { loadSettings } from "./study";
import { CLEANUP_LIMIT, deleteUnreferencedMedia } from "./mediaCleanup";
import { LISTEN_DESCRIPTIONS, LISTEN_HANDLERS, LISTEN_INSTRUCTIONS, LISTEN_SHAPES, LISTEN_WRITE } from "./listen/mcp";

export const INSTRUCTIONS = `tango: the learner's Japanese sentence-mining flashcards (one note = one card).
Note fields: word_form (target word, dictionary form), reading (kana), sentence (HTML; bold the target word with <b>),
explanation (HTML; Japanese), english (HTML; an English version of the explanation), audio/picture media keys, picture_text, source_url, frequency, ai_instructions, tags.
Adding media: create_upload_urls → PUT each file's bytes to its upload_url with exactly the returned headers (within ${UPLOAD_TTL_TEXT})
→ pass the returned key to create_note/update_note (sentence_audio_key, explanation_audio_key, picture_key), or reference an
uploaded image inside explanation HTML as <img src="${MEDIA_PATH}<key>"> (images from other hosts are stripped). Search before creating: create_note rejects
duplicates of (word_form, reading). Pitch accent is looked up automatically when pitch_accents is omitted.
Bulk work: export_snapshot writes every note with its card state to a file you download (one call, not thousands of
search_notes pages). apply_batch runs many write ops from one uploaded JSON file in a single call.
Shadowing: the learner records takes of a card's sentence over its native audio. list_recordings (status "not_reviewed") → get_recording
(presigned downloads of the take and the native audio, plus sentence, reading, pitch, earlier takes) → compare them → save_recording_feedback. list_shadow_marks: the sentences the learner skipped in Shadow mode, by default for bad audio, to fix or re-mine.
見る (watch): videos for the learner's 見る tab, of two kinds: hybrid (a real Japanese video with a help track) and summary (a narrated
Japanese summary we made of a source video, publish_video kind "summary"). create_upload_urls (video/mp4 with youtube_id for the video file; media types for the
thumbnail, narration, segment images and card media) → PUT the files → publish_video (validated; ≤ 30 min). The learner watches, Saves the staged
cards (they become real cards at the front of their new queue), asks for cards from other lines (mine requests), answers the quiz and rates
the video. list_watch_activity(since) reads all of that back; fulfil_mine_request and set_quiz_feedback answer it.
update_video_cards fixes a not-yet-saved card's media or explanation in place (no republish).
Lines: every video's transcript lines get English + word tokens (furigana, word cards in the player): list_video_lines_missing → put_video_lines.
get_domain_scores: their live 0–100 mastery per domain (weakest_first) to steer which domains the next videos train, plus their daily card
coverage per domain (card_coverage), which record_card_coverage writes from pipeline/watch/card-coverage.mjs.
list_heard: exactly which portions of the audiobooks and videos they listened to in a period, with the sentences inside them.
Every write is logged. Review history can never be edited or deleted through these tools.
${LISTEN_INSTRUCTIONS}`;

const selector = {
  card_ids: z.array(id).max(200).optional().describe("Card ids (from search_notes/get_note)."),
  note_ids: z.array(id).max(200).optional().describe("Note ids; selects each note's card. Combine freely with card_ids."),
};

const when = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/, `YYYY-MM-DD (${TZ_NAME}) or an ISO datetime`);

export const SHAPES = {
  search_notes: {
    query: z.string().max(200).optional().describe("Substring matched against word_form, reading and sentence."),
    tag: tag.optional().describe("Only notes with exactly this tag."),
    deck: z.string().max(200).optional().describe("Deck id or exact name."),
    has_ai_instructions: z.boolean().optional().describe("true: only notes where the learner left a note for the AI (non-empty ai_instructions); false: only notes without one."),
    flag: z.number().int().min(0).max(7).optional().describe("Only notes whose card has this flag (1 red, 2 orange, 3 green, 4 blue, 5 pink, 6 turquoise, 7 purple; 0 = unflagged)."),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).default(0),
  },
  get_note: {
    id: id.describe("Note id."),
    max_field_chars: z
      .number()
      .int()
      .min(0)
      .default(4000)
      .describe("Truncate longer HTML fields (listed in `truncated`); 0 = no limit. Never write back a truncated field."),
  },
  create_upload_urls: {
    files: z
      .array(
        z.object({
          content_type: z.enum(UPLOAD_CONTENT_TYPES).describe("MIME type of the file you will PUT; it is signed into the URL."),
          youtube_id: z
            .string()
            .regex(YOUTUBE_ID)
            .optional()
            .describe("Required with video/mp4 (a 見る video file): its key becomes video/<youtube_id>/<id>.mp4. With application/json: a 見る package for publish_video package_key (packages/<youtube_id>/<id>.json)."),
        }),
      )
      .min(1)
      .max(10),
  },
  create_note: {
    ...fieldShape,
    deck: z.string().max(200).optional().describe("Deck id or exact name (see get_stats). Default: the main deck."),
    pitch_accents: pitch.optional().describe("Override the automatic pitch lookup. " + pitch.description),
    allow_duplicate: z.boolean().default(false).describe("Create even if a note with the same word_form and reading exists."),
    queue_next: z
      .boolean()
      .default(false)
      .describe("Put the new card at the front of the deck's new queue, so it is the next new card studied. Default: the end."),
  },
  update_note: {
    id: id.describe("Note id."),
    version: z.number().int().min(1).describe("The note's version from get_note; the update fails with a conflict if it changed since."),
    ...Object.fromEntries(Object.entries(fieldShape).map(([k, v]) => [k, v.optional()])) as {
      [K in keyof typeof fieldShape]: z.ZodOptional<(typeof fieldShape)[K]>;
    },
    pitch_accents: pitch
      .nullable()
      .optional()
      .describe("Set pitch manually (" + pitch.description + "); null removes it. Changing word_form/reading without this re-looks it up."),
    allow_duplicate: z.boolean().default(false).describe("Allow a word_form/reading change that duplicates another note."),
  },
  delete_note: { id: id.describe("Note id. Soft delete: the note is hidden and its card suspended; history is kept.") },
  move_cards: { ...selector, deck: z.string().min(1).max(200).describe("Target deck id or exact name.") },
  create_deck: {
    name: z.string().trim().min(1).max(200).describe("Exact deck name."),
    config_from: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe("Deck id or exact name whose settings (deck_configs) the new deck shares; default the main deck."),
  },
  suspend_cards: selector,
  unsuspend_cards: selector,
  forget_cards: {
    ...selector,
    reset_counts: z.boolean().default(false).describe("Also zero the reps and lapses counters."),
  },
  reposition_new_cards: {
    ...selector,
    position: z
      .enum(["front", "end"])
      .default("front")
      .describe("front = before every other new card in the deck (studied next); end = after every card. Order follows the ids given."),
  },
  fail_cards: selector,
  generate_explanation_audio: {
    note_ids: z.array(id).min(1).max(MAX_TTS_NOTES).describe(`Notes to voice, at most ${MAX_TTS_NOTES} a call (each takes several seconds).`),
    force: z.boolean().default(false).describe("Replace explanation audio a note already has. Default: skip those notes."),
  },
  set_due: {
    ...selector,
    days: z.number().int().min(0).max(36_500).optional().describe("Due this many days from today (0 = today)."),
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .describe(`Due on this date (YYYY-MM-DD, ${TZ_NAME}; days roll over at 04:00).`),
    reset_interval: z.boolean().default(false).describe("Also set the interval to the new number of days until due."),
  },
  set_flag: {
    ...selector,
    flag: z.number().int().min(0).max(7).describe("0 clears; 1 red, 2 orange, 3 green, 4 blue, 5 pink, 6 turquoise, 7 purple (Anki's numbering)."),
  },
  export_snapshot: {
    deck: z.string().max(200).optional().describe("Deck id or exact name; default every deck."),
    lean: z.boolean().default(false).describe("Leave out explanation, english and previous_versions (has_explanation still says whether one exists)."),
  },
  apply_batch: {
    key: z.string().max(100).describe("The batches/<id>.json key from create_upload_urls (content_type application/json), after PUTting the file."),
    dry_run: z.boolean().default(false).describe("Only validate every op; nothing is applied and the file is kept."),
  },
  delete_unreferenced_media: {
    dry_run: z
      .boolean()
      .default(true)
      .describe("true (the default): only list what would go. Pass false, explicitly, to delete."),
    min_age_days: z
      .number()
      .int()
      .min(0)
      .max(36_500)
      .default(7)
      .describe("Only media rows created more than this many days ago (default 7; 0 = any age)."),
    limit: z
      .number()
      .int()
      .min(CLEANUP_LIMIT.min)
      .max(CLEANUP_LIMIT.max)
      .default(CLEANUP_LIMIT.default)
      .describe(`Most files handled in this call (${CLEANUP_LIMIT.default} by default, at most ${CLEANUP_LIMIT.max}), oldest first; \`remaining\` says how many more there are.`),
  },
  get_stats: { days: z.number().int().min(1).max(365).default(30).describe("Window for reviews per day and retention.") },
  lookup_pitch: {
    word: z.string().min(1).max(100).describe("Word as written, e.g. 詩吟."),
    reading: z.string().max(100).optional().describe("Kana reading; required for kanji words (no word-only matching)."),
  },
  list_recordings: {
    kind: z.enum(["card", "book"]).default("card").describe("Card or book takes; default card."),
    since: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/, `YYYY-MM-DD (${TZ_NAME}) or an ISO datetime`)
      .optional()
      .describe(`Only takes recorded at or after this: a date (YYYY-MM-DD, from 00:00 ${TZ_NAME}) or an ISO 8601 datetime.`),
    note_id: id.optional().describe("Only takes of this note."),
    status: z
      .enum(RECORDING_FILTERS)
      .default("all")
      .describe("not_reviewed: no feedback yet; reviewed: has feedback (flagged or not); flagged: feedback with drill: true."),
    limit: z.number().int().min(1).max(100).default(50),
  },
  get_recording: { id: id.describe("Recording id from list_recordings.") },
  list_shadow_marks: {
    kind: z
      .enum([...SHADOW_MARK_KINDS, "all"])
      .default("bad_audio")
      .describe("bad_audio (default): sentences the learner skipped because the audio is bad. Or not_now, too_hard, never (not a sentence), easy, graduated (\"Got it\"), all."),
    include_expired: z.boolean().default(false).describe("Also marks that have run out (a not_now or too_hard whose day has passed: the sentence is back in the pools)."),
    limit: z.number().int().min(1).max(200).default(50),
  },
  get_shadow_day: {
    day: z.number().int().optional().describe("Tango day number; default today. Reads only and never creates a day."),
  },
  set_shadow_day: {
    day: z.number().int().optional().describe("Today or tomorrow's Tango day number; default today."),
    note: z.string().optional().describe("Coach's note, 1–400 characters after trimming; can be sent alone."),
    items: z.array(z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("card"), noteId: z.string().min(1), why: z.enum(["again", "new"]), reason: z.string(), focus: z.string().optional() }),
      z.object({ kind: z.literal("book"), trackId: z.number().int().positive(), sentenceId: z.number().int().positive(), why: z.enum(["again", "new"]), reason: z.string(), focus: z.string().optional() }),
    ])).min(1).max(10).optional().describe("Ordered card or book sentences; reason 1–80, focus 1–40 characters after trimming."),
  },
  delete_recording: { id: id.describe("Recording id (from list_recordings) of the take to delete.") },
  save_recording_feedback: {
    id: id.describe("Recording id."),
    text: z.string().min(1).max(4000).describe("Feedback for the learner, shown on the Recordings page. Plain text; say what to work on, concretely."),
    tags: z.array(z.enum(FEEDBACK_TAGS)).max(FEEDBACK_TAGS.length).describe("What the problems were about: pitch, timing, vowel, devoicing, missing-word. [] if none."),
    drill: z.boolean().describe("true: the learner should shadow this sentence again (it shows as Flagged, and Shadow mode's Revisit brings it back the next day)."),
  },
  // Every field optional here so package_key can stand alone, and without its default, so a field the caller did not
  // send stays undefined (the handler refuses any field beside package_key, then validates the full shape).
  publish_video: {
    package_key: z
      .string()
      .max(200)
      .optional()
      .describe("Instead of the fields below: the packages/<youtube_id>/<id>.json key of the same arguments as JSON, uploaded via create_upload_urls."),
    ...(Object.fromEntries(
      Object.entries(PublishShape).map(([k, v]) => {
        const bare = v instanceof z.ZodDefault ? (v.unwrap() as z.ZodType) : v;
        return [k, (v.description ? bare.describe(v.description) : bare).optional()];
      }),
    ) as { [K in keyof typeof PublishShape]: z.ZodOptional<z.ZodType> }),
  },
  list_videos: {
    status: z.enum(["ready", "archived", "all"]).default("ready"),
    kind: z.enum(VIDEO_KINDS).optional().describe("Only this kind (hybrid or summary); absent = both."),
    limit: z.number().int().min(1).max(200).default(30),
  },
  get_video: {
    id: z.string().min(1).max(64).describe("Video id or YouTube id."),
    kind: z.enum(VIDEO_KINDS).optional().describe("With a YouTube id: which kind (needed when it has both a hybrid and a summary)."),
    include_transcript: z.boolean().default(false).describe("Also return the transcript cues (long)."),
  },
  archive_video: {
    id: z.string().min(1).max(64).describe("Video id or YouTube id."),
    kind: z.enum(VIDEO_KINDS).optional().describe("With a YouTube id: which kind (needed when it has both a hybrid and a summary)."),
    archived: z.boolean().default(true).describe("false puts it back in the feed."),
  },
  list_watch_activity: {
    since: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:\d{2})?)?$/, `YYYY-MM-DD (${TZ_NAME}) or an ISO datetime`)
      .describe(`A date (YYYY-MM-DD, from 00:00 ${TZ_NAME}) or an ISO 8601 datetime.`),
  },
  get_domain_scores: {
    weeks: z.number().int().min(1).max(26).default(8).describe("How many weekly points of history per domain (the last is the current week, up to now)."),
  },
  record_card_coverage: {
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD")
      .optional()
      .describe(`The day this is for (YYYY-MM-DD, ${TZ_NAME}). Default: today in ${TZ_NAME} (04:00 rollover).`),
    domains: z
      .array(
        z.object({
          domain: z.string().trim().min(1).max(50).describe("The domain, as in the pipeline (e.g. 病院・歯医者)."),
          coverage: z.number().min(0).max(100).describe("Median video coverage of the domain's fixed corpus, 0–100 (kept to 1 dp)."),
          videos: z.number().int().min(1).max(500).describe("How many corpus videos the median is over."),
          missing_words: z
            .array(
              z.object({
                word: z.string().min(1).max(50),
                count: z.number().int().min(1).describe("Times spoken across the domain's videos."),
                videos: z.number().int().min(1).describe("Videos it is spoken in."),
              }),
            )
            .max(20)
            .default([])
            .describe("The most-spoken words they have no card for, most first."),
        }),
      )
      .min(1)
      .max(50)
      .describe("One entry per domain; each domain at most once. Exactly card-coverage.mjs's work/card-coverage.json `domains`."),
  },
  set_quiz_feedback: {
    answer_id: id.describe("answer_id from list_watch_activity."),
    text: z.string().min(1).max(4000).describe("Feedback in English: what the learner got, what they missed (quote the real Japanese line from the clip, with a short English gloss). Plain text; shown under their answer."),
  },
  fulfil_mine_request: {
    request_id: id.describe("request_id from list_watch_activity (mine_requests)."),
    ...fieldShape,
    pitch_accents: pitch.optional(),
    allow_duplicate: z.boolean().default(false),
  },
  update_video_cards: {
    cards: z
      .array(
        z.object({
          id: id.describe("Video card id (get_video cards[].id)."),
          sentence_audio_key: z.string().max(200).optional().describe("New sentence audio: a key from create_upload_urls, uploaded first."),
          explanation_audio_key: z.string().max(200).optional().describe("New explanation audio (e.g. TTS): a key from create_upload_urls, uploaded first."),
          picture_key: z.string().max(200).optional().describe("New picture: a key from create_upload_urls, uploaded first."),
          explanation: fieldShape.explanation,
          english: fieldShape.english,
        }),
      )
      .min(1)
      .max(100)
      .describe("1–100 cards, each its id and the fields to change; omitted fields stay as they are."),
  },
  put_video_lines: PutLinesShape,
  list_video_lines_missing: ListMissingShape,
  list_heard: {
    since: when.optional().describe("Start of the period, by when they listened. Default: 24 hours ago (or everything new, with synced_since)."),
    until: when.optional().describe("End of the period (not included). Default: now."),
    synced_since: when.optional().describe("Only listening that reached the server after this: pass the synced_through of your last call to get what is new, a walk without signal that synced later included."),
    kind: z.enum(HEARD_KINDS).optional().describe("book = audiobook chapters, video = 見る videos, podcast = episodes."),
    item: z.string().max(64).optional().describe("One book id or video id."),
    include_sentences: z.boolean().default(true),
    min_share: z.number().min(0).max(1).default(0.5).describe("Leave out sentences of which less than this share was heard."),
    limit: z.number().int().min(1).max(2000).default(500).describe("Sentences per call."),
    offset: z.number().int().min(0).default(0),
  },
  ...LISTEN_SHAPES,
} as const;

const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const READ: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };

const DESCRIPTIONS: Record<keyof typeof SHAPES, string> = {
  list_heard:
    "What the learner really listened to or watched in a period, recorded every few seconds while sound was playing: per audiobook chapter or video, every play " +
    "in order (from_ms, to_ms, rate, started_at; a replay is a second play, a skip leaves a gap), the portions covered, and the transcript sentences inside " +
    "them with English where there is some, heard_share and times_heard. For a routine: keep synced_through and pass it as synced_since next time; the last few " +
    "seconds may repeat, so skip sentences you already handled. Long periods page by sentence: call again with offset = next_offset until it is null.",
  ...LISTEN_DESCRIPTIONS,
  search_notes:
    "Find notes by text, tag, deck or a pending note for the AI (has_ai_instructions), newest first. Use before create_note to avoid duplicates. Returns ids, short sentence text, card state and any ai_instructions. " +
    "A card whose note has ai_instructions is held out of review until they are cleared; fixing the note with update_note clears them.",
  get_note: "Read one note with all fields (HTML as stored), media keys, pitch, version and its card's scheduling state.",
  create_upload_urls:
    "Step 1 of adding media (or an apply_batch file, with content_type application/json). Returns one {key, upload_url, headers} per file. PUT the raw bytes to upload_url with exactly those headers " +
    `within ${UPLOAD_TTL_TEXT} (max ${MAX_MEDIA_BYTES / 1024 / 1024} MB each), then pass key to create_note/update_note. A ready-made curl command is included.`,
  create_note:
    "Add a sentence card (new, at the end of the deck's new queue, or at the front with queue_next). Media keys must already be uploaded. HTML is sanitised. " +
    "Fails on a duplicate (word_form + reading) unless allow_duplicate. Pitch is looked up automatically unless pitch_accents is given.",
  update_note:
    "Change some fields of a note; omitted fields stay as they are. Requires the current version (optimistic locking): on conflict, get_note again and retry. " +
    "Changing word_form/reading is checked for duplicates and refreshes the pitch. " +
    "Changing a field the card shows (word_form, reading, sentence, explanation, english, media keys, picture_text or pitch_accents) without passing ai_instructions " +
    "also clears ai_instructions, which returns a card the learner held for the AI to review; tags, previous_versions, frequency and source_url alone do not. " +
    "pass ai_instructions explicitly to keep or rewrite it, or ai_instructions: \"\" to release the card without other changes. Returns the stored ai_instructions.",
  delete_note: "Soft-delete a note: hidden from search and review, card suspended, review history kept.",
  move_cards: "Move cards to another deck. Scheduling is unchanged.",
  create_deck:
    "Create a deck (end of the deck list) sharing the settings of config_from (default the main deck). Idempotent: if a deck with this exact name " +
    "exists it is returned with existed: true. Returns { deck_id, name, existed }.",
  suspend_cards: "Suspend cards so they are not shown in review.",
  unsuspend_cards: "Return suspended cards to their queue.",
  forget_cards: "Reset cards to new, placed at the end of their deck's new queue. Memory state is cleared; review history is kept and a manual entry is added.",
  reposition_new_cards:
    "Move new cards to the front (default) or end of their deck's new queue, in the order given: the first id is studied first. " +
    "Only cards that are still new are moved; others are listed in skipped. Scheduling is otherwise unchanged and no history entry is added.",
  generate_explanation_audio:
    "Voice each note's explanation and save the clip as its explanation audio, made here so the caller needs no TTS key, Python or ffmpeg: " +
    `Gemini ${TTS_MODEL} (voice ${TTS_VOICE}), measured and time-stretched (pitch kept) to ${TARGET_MORAE_PER_SEC} morae/s like the sentence-mining skill, ` +
    `MP3, tagged ${TTS_TAG}. Notes with no explanation are skipped, and so are notes that already have explanation audio unless force. ` +
    "A note's ai_instructions stay as they are. Returns one result per note: made (key, morae, tempo, seconds, morae/s), skipped or failed with the reason.",
  fail_cards:
    "Mark cards as failed: exactly as if the learner pressed Again on each one now (new → learning, review → relearning with a lapse counted, " +
    "learning/relearning → back to the first step; FSRS memory, reps and the leech tag as a real Again). Each card is due immediately, " +
    "ahead of every other due card in its deck's reviewer, in the order given (card_ids first, then note_ids; the first id comes up first). " +
    "Inside one apply_batch, later fail_cards ops follow earlier ones; a separate later call goes in front of everything failed before. " +
    "Works on new cards, outside the new-card limit. Suspended cards are skipped and listed. Adds a manual history entry (not counted as a review in stats or daily limits).",
  set_due: "Reschedule review cards to a day (days from today, or a date). Cards that are new or in learning are skipped and listed. Adds a manual history entry.",
  set_flag: "Set or clear the flag on cards (Anki's colours, 1–7). Scheduling is unchanged.",
  export_snapshot:
    "Write every live note (all fields, tags) with its card state (deck, type, queue, interval_days, lapses, flag, due_day) to a JSON file " +
    "and return a presigned download URL valid for 15 minutes. Use it instead of paging search_notes when you need the whole collection.",
  apply_batch:
    'Apply many write ops in one call. Upload {"ops": [{"op": "create_note", "args": {...}}, ...]} via create_upload_urls ' +
    "(content_type application/json), then pass its key. Ops: create_note, update_note, delete_note, move_cards, suspend_cards, unsuspend_cards, " +
    "forget_cards, reposition_new_cards, fail_cards, set_due, set_flag, each taking that tool's arguments. \"$N\" in id/note_ids/card_ids means the note or card op N created. " +
    "Media can ride along inline: a top-level \"media\": {\"a1\": {\"content_type\": \"audio/mpeg\", \"data_base64\": \"…\"}} and \"@a1\" in a *_key field. " +
    "Every op is validated first (any invalid op: nothing applied); then they run in order and a failed op doesn't stop the rest. " +
    "The file is deleted once applied. Returns counts, failures, created ids and a download URL for the full results.",
  delete_unreferenced_media:
    "Clean up media files no note uses any more. When a note's audio or picture is replaced, the old file's media row drops to ref_count 0 " +
    "but the file stays in R2 for ever. Candidates: media/ keys whose row has ref_count 0 and was created more than min_age_days ago (default 7), " +
    "oldest first, at most limit per call. ref_count is not trusted alone: each candidate is checked against a live scan of every note, deleted " +
    "(restorable) notes included (the three *_key fields, /m/ URLs and [sound:] tags, and any media/ key in any text field), and of 見る videos " +
    "(thumbnail, help track), staged video cards, quiz items, recordings, Listen covers and settings. One still referenced is kept and listed in " +
    "still_referenced with what references it; its count is not changed. Only media/ keys that have a media row are touched (never batches/, " +
    "exports/, rec/, video/, covers/…; R2 objects without a row are out of scope). DRY RUN BY DEFAULT: dry_run true (the default) changes nothing and " +
    "returns { files, bytes, sample (first 20 keys with bytes and created_at), still_referenced, remaining, total }. Only dry_run: false deletes: " +
    "the rows (each only while still at ref_count 0), then the R2 objects; returns { deleted, bytes, sample, still_referenced, changed_concurrently, " +
    "re_referenced, remaining }. Deletion is permanent: there is no undo tool. The only way back is the backups: the nightly B2 job keeps a copy of " +
    "every media/ file older than a day (add-only, r2/<key>), and the rows are in D1 Time Travel (30 days) and the daily/monthly dumps. Deleting more " +
    "than about 2% of all media rows in one day trips the nightly backup's shrink alarm (an alert, not a failure of the backup itself). Not an apply_batch op.",
  get_stats: "Decks with ids and names, cards due today per deck, card totals by type, reviews per day and retention over the last N days.",
  lookup_pitch: "Pitch accent for a word from the bundled Kanjium dictionary (exact word + reading).",
  list_recordings: 
    "List the learner's shadowing takes, newest first. kind card (default): them speaking a card's sentence along with, or after, its native audio: id, note, word, reading, plain sentence, " +
    "duration, take number, speed, mode (overlap = shadowed over the audio with headphones; repeat = said after it), status and any feedback. " +
    "kind book: takes of a book or podcast sentence: id, book, track, start and end in the track, sentence, speaker, status, feedback, and the R2 bucket and key of the take and of the track. " +
    "Use status not_reviewed to find takes waiting for feedback.",
  list_shadow_marks:
    "Read-only. The learner's Shadow-mode skips, newest first: by default bad_audio, the sentences they skipped because their sentence audio is bad " +
    "(wrong, cut off, noisy, another sentence), for you to fix (re-record or re-source the audio, upload it, update_note sentence_audio_key) or re-mine. " +
    "Each: note_id, word_form, reading, plain sentence, sentence_audio_key, kind, created_at, until_at (null = never comes back), active, and the card " +
    "(id, deck_id, deck_name, queue). The mark stays after you fix the note: the learner un-skips it on the Revisit page. Kinds: not_now (back the next day), " +
    "too_hard (14 days), never (not a sentence), bad_audio, easy, graduated (\"Got it\" on Revisit). Deleted notes are left out.",
  get_shadow_day: "Read one daily shadowing list without creating it: its day, live items (missing sources are omitted), the coach's note, and `last`, the takes of the latest day with any in the seven days before. Available while the switch is off.",
  set_shadow_day: "Replace today's or tomorrow's untouched daily shadowing list with 1–10 card or book sentences and/or set the day's coach note. The learner only sees it while shadowDaily is on. The list is final: Tango adds nothing to it, so include what is still open from the day before (get_shadow_day) and send ten. A day with something done cannot be replaced (the note is then not saved either); send the note alone.",
  get_recording:
    "One take for analysis: presigned GET URLs (15 minutes) with ready curl commands for the take and the note's native sentence audio, " +
    "plus the sentence (HTML and plain), word, reading, pitch accent with pattern names, the take's speed and mode, its feedback, and the note's other takes.",
  publish_video:
    "見る: create a video, or replace the one with the same kind and youtube_id. kind hybrid (default): a real Japanese video with a help track. " +
    "kind summary: a narrated Japanese summary we made of youtube_id (the source); give source_lang, source_title, source_channel and narrator, " +
    "and help_track may be {segments: []}. A hybrid and a summary of the same youtube_id are two videos. Upload first (create_upload_urls: the video as video/mp4 with youtube_id; " +
    "thumbnail, narration mp3s, segment images and card audio/pictures as media). Validated: duration ≤ 1800 s, help-track segments " +
    "(kind primer|next|catch|replay|recap, at, level 1–3, body_html limited to b/br/ruby/rt/span.nw and sanitised), transcript cues i = 0, 1, 2…, " +
    "quiz clips inside the video, card cues that exist, every media key uploaded. Quiz items take question_en, reference_en and key_points_en " +
    "(English shown under a Japanese quiz item; optional, and not needed when the quiz itself is written in English). Cards are staged (not in the queue) until the learner presses Save. A card " +
    "whose word they already know (already_known, or a note with the same word_form + reading whose card is studied) starts unticked; if they tick it, Save updates that note in place instead of adding a duplicate (and restores its card if suspended): " +
    "each field the card provides (sentence, explanation, english, media, source_url) overwrites the note's, an empty one keeps it (old sentence " +
    "archived in previous_versions, tags added, scheduling kept). " +
    "A card whose word is an unstudied NEW card in their deck (suspended too) starts ticked with that note_id (cards.in_deck counts them): Save moves that existing " +
    "card to the front of the new queue in video order (unsuspended) and updates its note the same way, instead of adding a note. A replace keeps their progress, answers, " +
    "added/moved/skipped cards and mine requests, re-classifies the staged ones against their deck as it is now, and keeps the quiz once it has answers (then only its English is updated, " +
    "on items whose Japanese question is unchanged at the same position). Too big to pass inline (a long transcript through a gateway " +
    "with a request cap)? Upload the same arguments as JSON (create_upload_urls: application/json with the youtube_id, ≤ 5 MB) and pass only " +
    "package_key; it is validated the same way and deleted once published.",
  list_videos: `見る videos, newest first (kind filters hybrid or summary): id, kind, youtube_id, source fields, title, stats, help length, cards ready/added (cards_added counts new notes and existing new cards moved forward), progress, completion, rating (difficulty), stars (how much the learner liked it, 1–5, null = not rated), and expires_at / expired: R2 deletes a video's mp4 ${VIDEO_RETENTION_DAYS} days after upload, and the feed hides it a day before. Archive expired ones (archive_video), or publish the package again for a fresh upload. sound_kept: the sound of a video they watched stays after that (true when any upload of this video has it).`,
  get_video:
    "One 見る video: metadata, help track, staged cards (state staged|added|moved|skipped|already_known; note_id: the note made by Save (added), " +
    "or the learner's existing new card's note that Save moves (staged/skipped: in the deck) or moved (moved); full payload), quiz items (with question_en, reference_en, key_points_en; null when none) with " +
    "The learner's latest answer and its feedback, and heart requests (word and status: pending, fulfilled or have). include_transcript adds the cues, each with " +
    "en and tokens (put_video_lines; null when not written yet or stale); without it, cue_count and lines_done.",
  archive_video: "Hide a 見る video from the feed (archived: false brings it back). Nothing is deleted; the R2 video file expires on its own after 30 days.",
  list_watch_activity:
    "What the learner did in 見る since a date, in one call, for picking and tuning the next videos: videos published or touched since then (with kind " +
    "hybrid|summary and source_lang) with progress, " +
    "watched seconds, completion, rating (difficulty: too_easy|just_right|too_hard), stars (how much they liked it: 1–5, null = not rated; low stars = pick fewer like it), card counts (added = new notes, moved = existing new cards moved to the front); " +
    "each Save/skip decision (state added|moved|skipped, with note_id); quiz answers with the question, " +
    "reference, key points (and their English: question_en, reference_en, key_points_en), their typed answer (Japanese or English) and self-rating (got_it|partly|missed) and any feedback; and every pending heart request " +
    "(with its word, line, times and neighbours) plus fulfilled and have requests closed since the date.",
  get_domain_scores:
    "見る domain mastery, live: one 0–100 score per domain (the 12 pipeline domains in order, then any other domain in the data), the same numbers " +
    "as the learner's /watch/domains page. Score = 100 × (0.7 × quiz + 0.3 × finished); quiz = mean of their latest self-rating per question (got_it 1, " +
    "partly 0.5, missed 0) × the video's difficulty (easy 0.6, medium 0.8, hard 1.0); finished = completed ÷ started (never-started videos don't " +
    "count; no answers yet = finished only). has_data false = nothing watched there yet (score 0, not a measurement). Each domain also has " +
    "score_4_weeks_ago, its counts and weekly history; weakest_first lists domains to steer the next picks toward (no data first, then lowest score). " +
    "card_coverage: the latest daily card coverage per domain (0–100, see record_card_coverage) with coverage_4_weeks_ago (or the earliest snapshot " +
    "when there are not 4 weeks yet: compared_to says which date), missing_words and daily history (last 56 days).",
  record_card_coverage:
    "Record one day's 見る card coverage per domain (pipeline/watch/card-coverage.mjs → work/card-coverage.json, passed as is): the median " +
    "share of the domain's fixed caption corpus the learner knows (their review cards' words and sentences, plus the JLPT N5/N4 basics), its video count and the most-spoken words they have no card for. Shown as the " +
    "Cards layer on /watch/domains and returned by get_domain_scores. Recording a date again replaces every row of that date.",
  set_quiz_feedback:
    "Write AI feedback on one of the learner's quiz answers (shown in purple under their answer), in English: what they got and what they missed, quoting the " +
    "real Japanese line from the clip with a short English gloss. Their answer may be in Japanese or English. Replaces earlier feedback on it.",
  fulfil_mine_request:
    "Make a card for a pending Watch heart (the request's word; when that is only a piece of a word in the line, the whole word), or close a duplicate as have; an unstudied existing card moves to the front of the main deck's new queue without changing its note. " +
    "A have request counts as done. A repeat changes nothing; repeated have results may have null note_id and card_id. pending: true means nothing was written: retry the current request, or, with ambiguous: true, several notes have this word and reading; note_ids lists them. Pass allow_duplicate or leave it pending and report it.",
  update_video_cards:
    "見る: change the content of video cards that are not notes yet (state staged, already_known or skipped) without republishing the video: " +
    "sentence_audio_key, explanation_audio_key, picture_key, explanation, english. Omitted fields stay as they are; the HTML is sanitised as publish_video's is, " +
    "and every media key is checked as publish_video checks it (uploaded, allowed type, size). A card in state added or moved is refused: its note is the " +
    "source of truth, change it with update_note on its note_id. Each card is reported on its own (ok, or error: unknown id, refused state, bad media key); " +
    "one bad card does not stop the rest. The learner's activity (list_watch_activity, saved at) is not touched. Returns { updated, failed, results }.",
  put_video_lines:
    "見る: write English + word tokens for lines (transcript cues) of one video, by cue index; a line already written is replaced. " +
    `Up to ${MAX_LINES_PER_PUT} lines per call. en: natural English for the whole line, in the speaker's register (not a summary). tokens: the line ` +
    "split into words in order, [{surface, reading?, base?, new?}]: reading in hiragana for words with kanji (furigana), base = dictionary form, " +
    "new = not in the learner's known words. Joined, the surfaces must spell the line (whitespace aside), else the call fails naming the line. " +
    "Make tokens with pipeline/watch/lines.mjs (Sudachi); Tango does not tokenize. The player shows the English under each line (or on a tap), " +
    "furigana and a card per word. The line's text is recorded: a republish that changes a line makes it stale (list_video_lines_missing).",
  list_video_lines_missing:
    "見る: which transcript lines have no English + tokens yet (missing, with their Japanese and times) or were written from text that has " +
    "changed since (stale, with what they were written from), per video. One video (video_id), or every ready video newest first that has gaps " +
    "(for the daily routine and the backfill). Counts (cue_count, done, total_missing) are complete; the lists stop at limit. Then put_video_lines.",
  delete_recording:
    "Delete one shadowing take for good: its audio (rec/…) in R2, then its recordings row (if the audio delete fails, the take is kept and this errors; retrying is safe). Only that take goes: the card's reviews and " +
    "scheduling, shadow_marks and the note's other takes are untouched, and the other takes keep their take numbers (so a card's numbers can " +
    "have gaps). Permanent, no undo tool; the learner does the same from the Shadow page's Delete. Use it only when the learner asks. Returns the deleted take's " +
    "summary and audio_key. An unknown id is an error (No recording …).",
  save_recording_feedback: 
    "Write your feedback on a card or book take: text, tags (pitch, timing, vowel, devoicing, missing-word) and drill. Replaces earlier feedback on that take and marks it reviewed. " +
    "The audio itself is never changed.",
};

const cut = (s: string, n: number) => (n && s.length > n ? `${s.slice(0, n)}…[+${s.length - n} chars]` : s);

/** Pitch data as the MCP tools return it: with each accent also spelled out as a high/low pattern. */
const withPatterns = <P extends Pick<PitchData, "accents" | "morae">>(p: P) => ({ ...p, patterns: p.accents.map((x) => patternOf(x, p.morae.length)) });

/** Args as logged: long strings (HTML) shortened. */
const LOG_ITEMS = 50;
export function logArgs(v: unknown, max = 300): unknown {
  if (typeof v === "string") return cut(v, max);
  // A long array (a put_transcript's sentences) keeps its first LOG_ITEMS and a count of the rest.
  if (Array.isArray(v)) return v.length > LOG_ITEMS ? [...v.slice(0, LOG_ITEMS).map((x) => logArgs(x, max)), `[+${v.length - LOG_ITEMS} items]`] : v.map((x) => logArgs(x, max));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, logArgs(x, max)]));
  return v;
}

function cardView(c: typeof cards.$inferSelect | undefined) {
  if (!c) return null;
  return {
    id: c.id,
    deck_id: c.deckId,
    type: c.type,
    queue: c.queue,
    due_day: c.dueDay,
    due_at: c.dueAt,
    new_position: c.newPosition,
    interval_days: c.intervalDays,
    stability: c.stability,
    difficulty: c.difficulty,
    reps: c.reps,
    lapses: c.lapses,
    flag: c.flag,
  };
}

function fullNote(n: NoteRow, max: number) {
  const truncated: string[] = [];
  const f = (name: string, v: string) => {
    if (max && v.length > max) truncated.push(name);
    return cut(v, max);
  };
  return {
    id: n.id,
    version: n.version,
    word_form: n.wordForm,
    reading: n.reading,
    sentence: f("sentence", n.sentence),
    explanation: f("explanation", n.explanation),
    english: f("english", n.english),
    sentence_audio_key: n.sentenceAudioKey,
    explanation_audio_key: n.explanationAudioKey,
    picture_key: n.pictureKey,
    picture_text: n.pictureText,
    pitch: n.pitchJson ? JSON.parse(n.pitchJson) : null,
    pitch_html: f("pitch_html", n.pitchHtml),
    frequency: n.frequencyAddon,
    frequency_yomitan: n.frequencyYomitan,
    source_url: n.sourceUrl,
    ai_instructions: n.aiInstructions,
    previous_versions: f("previous_versions", n.previousVersions),
    tags: JSON.parse(n.tagsJson) as string[],
    created_at: new Date(n.createdAt).toISOString(),
    updated_at: new Date(n.updatedAt).toISOString(),
    ...(truncated.length ? { truncated } : {}),
  };
}

/** A date (YYYY-MM-DD) is the start of that day in Japan; anything else must parse as an ISO datetime. */
export function sinceMs(s: string): number {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(s) ? localMidnightMs(s) : Date.parse(s);
  if (Number.isNaN(ms)) throw new HttpError(400, `since: cannot read "${s}" as a date or ISO datetime`);
  return ms;
}

function recordingSummary(r: RecordingRow) {
  return {
    id: r.id,
    note_id: r.noteId,
    created_at: new Date(r.createdAt).toISOString(),
    duration_ms: r.durationMs,
    take: r.take,
    speed: r.speed,
    mode: r.mode,
    source: r.source,
    status: statusOf(r),
    feedback: r.reviewedAt
      ? { text: r.feedbackText, tags: JSON.parse(r.feedbackTagsJson) as FeedbackTag[], drill: r.drill, reviewed_at: new Date(r.reviewedAt).toISOString() }
      : null,
  };
}

type BookTakeRow = {
  id: string; book_title: string; track_id: number; start_ms: number; end_ms: number; sentence: string; speaker: string | null;
  take_number: number; duration_ms: number; created_at: string; r2_key: string; mime_type: string; track_key: string; track_bytes: number;
  reviewed_at: number | null; drill: number; feedback_text: string; feedback_tags_json: string;
};
const BOOK_TAKES = `SELECT r.id, b.title AS book_title, r.track_id, r.sentence_start_ms AS start_ms,
  r.sentence_end_ms AS end_ms, r.sentence_text AS sentence, r.speaker, r.take_number, r.duration_ms,
  r.created_at, r.r2_key, r.mime_type, t.audio_key AS track_key, t.size_bytes AS track_bytes,
  r.reviewed_at, r.drill, r.feedback_text, r.feedback_tags_json
  FROM shadowing_recordings r JOIN tracks t ON t.id = r.track_id JOIN books b ON b.id = t.book_id`;
function bookTakeSummary(r: BookTakeRow) {
  return {
    id: r.id, book_title: r.book_title, track_id: r.track_id, start_ms: r.start_ms, end_ms: r.end_ms,
    sentence: r.sentence, speaker: r.speaker, take: r.take_number, take_number: r.take_number, duration_ms: r.duration_ms,
    created_at: new Date(r.created_at.replace(" ", "T") + "Z").toISOString(),
    status: statusOf({ reviewedAt: r.reviewed_at, drill: !!r.drill }),
    feedback: r.reviewed_at ? { text: r.feedback_text, tags: JSON.parse(r.feedback_tags_json) as FeedbackTag[], drill: !!r.drill, reviewed_at: new Date(r.reviewed_at).toISOString() } : null,
    take_audio: { bucket: "tango-audiobooks", key: r.r2_key, content_type: r.mime_type },
    native_audio: { bucket: "tango-audiobooks", key: r.track_key, bytes: r.track_bytes },
  };
}

const ok = (v: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(v) }] });
const fail = (msg: string): CallToolResult => ({ content: [{ type: "text", text: msg }], isError: true });

/** Fresh server per request (stateless). `getDb` is lazy so tests can list tools without bindings. */
/** `origin` is the request's (聴く add_chapters signs upload URLs on this Worker). */
export function buildMcpServer(getDb: () => Db, origin?: string) {
  const server = new McpServer({ name: "tango", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  const log = async (tool: string, args: unknown, summary: string) => {
    try {
      await getDb().insert(mcpLog).values({ id: ulid(), at: Date.now(), tool, argsJson: JSON.stringify(logArgs(args)), resultSummary: cut(summary, 500) });
    } catch (e) {
      console.error("mcp_log insert failed", e);
    }
  };

  function tool<K extends keyof typeof SHAPES>(
    name: K,
    write: boolean | "destructive",
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fn: (args: any, d: Db, origin?: string) => Promise<unknown>,
  ) {
    server.registerTool(
      name,
      { description: DESCRIPTIONS[name], inputSchema: SHAPES[name] as z.ZodRawShape, annotations: write === "destructive" ? DESTRUCTIVE : write ? WRITE : READ },
      async (args: Record<string, unknown>) => {
        try {
          const result = await fn(args, getDb(), origin);
          if (write) await log(name, args, JSON.stringify(result));
          return ok(result);
        } catch (e) {
          const msg = errorMessage(e);
          if (write) await log(name, args, `error: ${msg}`);
          return fail(msg);
        }
      },
    );
  }

  tool("search_notes", false, async (a: { query?: string; tag?: string; deck?: string; has_ai_instructions?: boolean; flag?: number; limit: number; offset: number }, d) => {
    const deckId = a.deck ? (await resolveDeck(d, a.deck)).id : undefined;
    const rows = await searchNotes(d, { query: a.query, tag: a.tag, deckId, hasAiInstructions: a.has_ai_instructions, flag: a.flag, limit: a.limit, offset: a.offset });
    return {
      count: rows.length,
      offset: a.offset,
      results: rows.map(({ note, card }) => ({
        id: note.id,
        version: note.version,
        word_form: note.wordForm,
        reading: note.reading,
        sentence: cut(plainText(note.sentence), 160),
        ...(note.aiInstructions ? { ai_instructions: note.aiInstructions } : {}),
        tags: JSON.parse(note.tagsJson),
        card: { id: card.id, deck_id: card.deckId, type: card.type, queue: card.queue, due_day: card.dueDay, interval_days: card.intervalDays, lapses: card.lapses, flag: card.flag },
      })),
    };
  });

  tool("get_note", false, async (a: { id: string; max_field_chars: number }, d) => {
    const { note, card } = await noteWithCard(d, a.id);
    return { ...fullNote(note, a.max_field_chars), card: cardView(card) };
  });

  tool("create_upload_urls", true, async (a: { files: UploadFile[] }) => ({ uploads: await createUploadUrls(a.files) }));

  // Write tools, also the ops apply_batch runs.
  const writes = {
    create_note: async (a: Record<string, unknown>, d: Db) => {
      const { deck, ...f } = a;
      const r = await createNote(d, { ...(f as Parameters<typeof createNote>[1]), deck_id: deck as string | undefined });
      return { note_id: r.noteId, card_id: r.cardId, deck_id: r.deckId, pitch: r.pitch };
    },
    update_note: async (a: Record<string, unknown>, d: Db) => {
      const { id: noteId, version, allow_duplicate, ...f } = a as { id: string; version: number; allow_duplicate: boolean };
      // updateNote releases a held card when a shown field changes and ai_instructions is not passed (releasesHold).
      const n = await updateNote(d, noteId, version, { ...f, allow_duplicate });
      // ai_instructions as stored now: "" means the card is back in review.
      return { id: n.id, version: n.version, updated_fields: Object.keys(f), ai_instructions: n.aiInstructions, pitch: n.pitchJson ? JSON.parse(n.pitchJson) : null };
    },
    delete_note: async (a: { id: string }, d: Db) => {
      await softDeleteNote(d, a.id);
      return { deleted: a.id };
    },
    move_cards: (a: CardSelector & { deck: string }, d: Db) => moveCards(d, a, a.deck),
    suspend_cards: (a: CardSelector, d: Db) => suspendCards(d, a),
    unsuspend_cards: (a: CardSelector, d: Db) => unsuspendCards(d, a),
    forget_cards: (a: CardSelector & { reset_counts: boolean }, d: Db) => forgetCards(d, a, a.reset_counts),
    reposition_new_cards: (a: CardSelector & { position: "front" | "end" }, d: Db) => repositionNewCards(d, a, a.position),
    fail_cards: async (a: CardSelector, d: Db, cursor?: FailCursor) => failCards(d, await loadSettings(d), a, Date.now(), cursor),
    set_due: async (a: CardSelector & { days?: number; date?: string; reset_interval: boolean }, d: Db) =>
      setDue(d, await loadSettings(d), a, { days: a.days, date: a.date }, a.reset_interval),
    set_flag: (a: CardSelector & { flag: number }, d: Db) => setFlag(d, a, a.flag),
  } as const;
  // Only (args, db): tool() passes the request origin third, which a write must not take for its own third argument.
  for (const [name, fn] of Object.entries(writes)) tool(name as keyof typeof writes, true, (a, d) => (fn as (a: unknown, d: Db) => Promise<unknown>)(a, d));

  tool("create_deck", true, async (a: { name: string; config_from?: string }, d) => {
    const { deck, existed } = await ensureDeck(d, a.name, a.config_from);
    return { deck_id: deck.id, name: deck.name, existed };
  });

  tool("generate_explanation_audio", true, (a: { note_ids: string[]; force: boolean }, d) => generateExplanationAudio(d, a.note_ids, { force: a.force }).then((results) => ({ results })));
  tool("export_snapshot", false, (a: { deck?: string; lean: boolean }, d) => exportSnapshot(d, a));
  tool("apply_batch", true, (a: { key: string; dry_run: boolean }, d) => {
    // One cursor per batch, so the order given holds across several fail_cards ops.
    const failCursor: FailCursor = { next: null };
    return applyBatch(
      a.key,
      a.dry_run,
      Object.fromEntries(
        Object.entries(writes).map(([name, fn]) => {
          const shape = z.object(SHAPES[name as keyof typeof writes] as z.ZodRawShape);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return [name, { validate: (x: unknown) => shape.safeParse(x) as any, run: (x: unknown) => (fn as (a: unknown, d: Db, c: FailCursor) => Promise<unknown>)(x, d, failCursor) }];
        }),
      ),
      log,
    );
  });
  // Deliberately not one of `writes`: a permanent R2 deletion must not be reachable from an uploaded batch file, only
  // as its own call, which a gateway can put in front of a human ("destructive").
  tool("delete_unreferenced_media", "destructive", (a: { dry_run: boolean; min_age_days: number; limit: number }, d) =>
    deleteUnreferencedMedia(d, { dryRun: a.dry_run, minAgeDays: a.min_age_days, limit: a.limit }),
  );
  tool("get_stats", false, async (a: { days: number }, d) => getStats(d, await loadSettings(d), a.days));
  tool("lookup_pitch", false, async (a: { word: string; reading?: string }, d) => {
    const p = await lookupPitch(d, a.word, a.reading ?? "");
    return p ? withPatterns(p) : { found: false, note: "No exact (word, reading) match; pass pitch_accents yourself if you know it." };
  });

  tool("list_recordings", false, async (a: { kind: "card" | "book"; since?: string; note_id?: string; status: RecordingFilter; limit: number }, d) => {
    if (a.kind === "book") {
      if (a.note_id) throw new HttpError(400, "note_id is only for card takes");
      const since = a.since ? sinceMs(a.since) : undefined;
      const where = [since === undefined ? null : "CAST(strftime('%s', r.created_at) AS INTEGER) * 1000 >= ?", a.status === "not_reviewed" ? "r.reviewed_at IS NULL AND r.drill = 0" : a.status === "reviewed" ? "r.reviewed_at IS NOT NULL" : a.status === "flagged" ? "r.drill = 1" : null].filter(Boolean).join(" AND ");
      const rows = (await raw(d).prepare(`${BOOK_TAKES} ${where ? `WHERE ${where}` : ""} ORDER BY r.created_at DESC, r.id DESC LIMIT ?`).bind(...(since === undefined ? [] : [since]), a.limit).all<BookTakeRow>()).results;
      return { count: rows.length, results: rows.map(bookTakeSummary) };
    }
    const rows = await listRecordings(d, { since: a.since ? sinceMs(a.since) : undefined, noteId: a.note_id, status: a.status, limit: a.limit });
    return {
      count: rows.length,
      results: rows.map((r) => ({ ...recordingSummary(r), word_form: r.wordForm, reading: r.reading, sentence: cut(r.sentenceText, 160) })),
    };
  });

  tool("get_recording", false, async (a: { id: string }, d) => {
    const { recording: r, note, card, takes } = await recordingDetail(d, a.id);
    const pitch = note?.pitchJson ? (JSON.parse(note.pitchJson) as { accents: number[]; morae: string[] }) : null;
    const [take, native] = await Promise.all([presignGet(r.key), note?.sentenceAudioKey ? presignGet(note.sentenceAudioKey) : null]);
    return {
      ...recordingSummary(r),
      take_audio: { key: r.key, content_type: r.contentType, bytes: r.bytes, ...take },
      native_audio: note?.sentenceAudioKey ? { key: note.sentenceAudioKey, ...native } : null,
      note: note
        ? {
            id: note.id,
            card_id: card?.id ?? null,
            word_form: note.wordForm,
            reading: note.reading,
            sentence: note.sentence,
            sentence_text: plainText(note.sentence),
            pitch: pitch ? withPatterns(pitch) : null,
          }
        : null,
      earlier_takes: takes.filter((t) => t.id !== r.id && t.createdAt <= r.createdAt).map(recordingSummary),
      later_takes: takes.filter((t) => t.id !== r.id && t.createdAt > r.createdAt).map(recordingSummary),
    };
  });

  tool("list_shadow_marks", false, async (a: { kind: ShadowMarkKind | "all"; include_expired: boolean; limit: number }, d) => {
    const rows = await listMarks(d, { kind: a.kind === "all" ? null : a.kind, includeExpired: a.include_expired, limit: a.limit });
    return {
      count: rows.length,
      results: rows.map((r) => ({
        note_id: r.noteId,
        word_form: r.wordForm,
        reading: r.reading,
        sentence: cut(r.sentence, 160),
        sentence_audio_key: r.sentenceAudioKey,
        kind: r.kind,
        created_at: new Date(r.createdAt).toISOString(),
        until_at: r.untilAt === null ? null : new Date(r.untilAt).toISOString(),
        active: r.active,
        card: r.card && { id: r.card.id, deck_id: r.card.deckId, deck_name: r.card.deckName, queue: r.card.queue },
      })),
    };
  });

  tool("get_shadow_day", false, async (a: { day?: number }, d) => getDay(d, await loadSettings(d), a.day));
  tool("set_shadow_day", true, async (a: { day?: number; items?: DayInput[]; note?: string }, d) => setDay(d, await loadSettings(d), a));

  // Destructive, and like delete_unreferenced_media not an apply_batch op: a permanent R2 deletion is its own call.
  tool("delete_recording", "destructive", async (a: { id: string }, d) => {
    const r = await deleteRecording(d, a.id);
    if (!r) throw new HttpError(404, `No recording ${a.id}`);
    return { deleted: true, ...recordingSummary(r), audio_key: r.key };
  });

  tool("save_recording_feedback", true, async (a: { id: string; text: string; tags: FeedbackTag[]; drill: boolean }, d) => {
    if (await raw(d).prepare("SELECT 1 FROM recordings WHERE id = ?").bind(a.id).first()) return recordingSummary(await saveFeedback(d, a.id, a));
    const now = Date.now();
    const result = await raw(d).prepare("UPDATE shadowing_recordings SET feedback_text = ?, feedback_tags_json = ?, drill = ?, reviewed_at = ? WHERE id = ?")
      .bind(a.text, JSON.stringify([...new Set(a.tags)]), Number(a.drill), now, a.id).run();
    if (!result.meta.changes) throw new HttpError(404, `No recording ${a.id}`);
    const row = await raw(d).prepare(`${BOOK_TAKES} WHERE r.id = ?`).bind(a.id).first<BookTakeRow>();
    return bookTakeSummary(row!);
  });

  tool("publish_video", true, async (a: Record<string, unknown>, d) => {
    const { package_key, ...rest } = a;
    if (package_key === undefined) return publishVideo(d, parsePublish(rest));
    const inline = Object.keys(rest).filter((k) => rest[k] !== undefined);
    if (inline.length) throw new HttpError(400, `Pass either package_key or the video's fields, not both (got ${inline.join(", ")})`);
    return publishVideoFromPackage(d, package_key as string);
  });
  tool("list_videos", false, async (a: { status: "ready" | "archived" | "all"; kind?: VideoKind; limit: number }, d) => {
    const [rows, sounds] = await Promise.all([listVideos(d, { status: a.status, kind: a.kind, limit: a.limit }), keptSounds()]);
    const kept = new Set([...sounds].map((k) => k.split("/")[1]));
    return { count: rows.length, results: rows.map((v) => ({ ...videoForMcp(v), sound_kept: kept.has(v.id) })) };
  });
  tool("get_video", false, async (a: { id: string; kind?: VideoKind; include_transcript: boolean }, d) => {
    const v = await videoRow(d, a.id, a.kind);
    const x = await videoDetail(d, v.id);
    const cards = await d.select().from(videoCards).where(eq(videoCards.videoId, v.id)).orderBy(asc(videoCards.position));
    return {
      ...videoForMcp(x.video),
      video_key: v.videoKey,
      thumbnail_key: v.thumbKey,
      saved_at: x.video.savedAt ? new Date(x.video.savedAt).toISOString() : null,
      help_track: x.help,
      // include_transcript: each cue with its en and tokens (null until put_video_lines, or when the line changed since).
      transcript: a.include_transcript ? x.transcript : { cue_count: x.transcript.cues.length, lines_done: x.transcript.cues.filter((c) => c.en !== null).length },
      cards: cards.map((c) => ({ id: c.id, position: c.position, cue: c.cue, word_form: c.wordForm, state: c.state, source: c.source, note_id: c.noteId, payload: JSON.parse(c.payloadJson) })),
      quiz: x.quiz.map((q) => ({
        id: q.id,
        start: q.startS,
        end: q.endS,
        question: q.question,
        reference: q.reference,
        key_points: q.keyPoints,
        question_en: q.questionEn,
        reference_en: q.referenceEn,
        key_points_en: q.keyPointsEn.length ? q.keyPointsEn : null,
        latest_answer: q.answer && { answer_id: q.answer.id, text: q.answer.answerText, self_rating: q.answer.selfRating, answered_at: new Date(q.answer.answeredAt).toISOString(), feedback_text: q.answer.feedbackText },
      })),
      mine_requests: x.mine.map((m) => ({ request_id: m.id, cue: m.cue, word: m.word, status: m.status, created_at: new Date(m.createdAt).toISOString() })),
    };
  });
  tool("archive_video", true, async (a: { id: string; kind?: VideoKind; archived: boolean }, d) => archiveVideo(d, a.id, a.archived, Date.now(), a.kind));
  tool("get_domain_scores", false, async (a: { weeks: number }, d) => {
    const r = await domainScores(d, (await loadSettings(d)).crtMs, { weeks: a.weeks });
    return {
      formula: r.formula,
      now: new Date(r.now).toISOString(),
      four_weeks_ago: new Date(r.thenAt).toISOString(),
      weakest_first: weakestFirst(r.domains),
      domains: r.domains.map((x) => ({
        domain: x.domain,
        score: x.score,
        has_data: x.hasData,
        score_4_weeks_ago: x.then,
        quiz: x.quiz === null ? null : Math.round(x.quiz * 1000) / 1000,
        finished: x.finished === null ? null : Math.round(x.finished * 1000) / 1000,
        videos: x.videos,
        started: x.started,
        completed: x.completed,
        answers: x.answers,
        history: r.weeks.map((w, i) => ({ week_ending: w.end, score: x.series[i] })),
      })),
      card_coverage: {
        formula: r.cards.formula,
        latest_date: r.cards.latest,
        domains: r.cards.domains.map((c) => ({
          domain: c.domain,
          coverage: c.coverage,
          date: c.date,
          videos: c.videos,
          coverage_4_weeks_ago: c.full ? c.then : null,
          compared_to: c.thenDate === null ? null : { date: c.thenDate, coverage: c.then, full_4_weeks: c.full },
          missing_words: c.missing,
          history: c.history,
        })),
      },
    };
  });
  tool("record_card_coverage", true, async (a: { date?: string; domains: CardCoverageInput[] }, d) => {
    const crtMs = (await loadSettings(d)).crtMs;
    const now = Date.now();
    return recordCardCoverage(d, a.date ?? dateOfDay(dayNumber(now, crtMs), crtMs), a.domains, now);
  });
  tool("update_video_cards", true, async (a: { cards: Parameters<typeof updateVideoCards>[1] }, d) => updateVideoCards(d, a.cards));
  tool("put_video_lines", true, async (a: { video_id: string; kind?: VideoKind; lines: Parameters<typeof putVideoLines>[3] }, d) => putVideoLines(d, a.video_id, a.kind, a.lines));
  tool("list_video_lines_missing", false, async (a: { video_id?: string; kind?: VideoKind; limit: number; videos_limit: number }, d) =>
    listVideoLinesMissing(d, { ref: a.video_id, kind: a.kind, limit: a.limit, videosLimit: a.videos_limit }),
  );
  tool("list_watch_activity", false, async (a: { since: string }, d) => watchActivity(d, sinceMs(a.since)));
  tool("set_quiz_feedback", true, async (a: { answer_id: string; text: string }, d) => setQuizFeedback(d, a.answer_id, a.text));
  tool("fulfil_mine_request", true, async (a: { request_id: string } & Parameters<typeof fulfilMineRequest>[2], d) => {
    const { request_id, ...f } = a;
    return fulfilMineRequest(d, request_id, f);
  });

  tool("list_heard", false, async (a: { since?: string; until?: string; synced_since?: string; kind?: HeardKind; item?: string; include_sentences: boolean; min_share: number; limit: number; offset: number }, d) =>
    listHeard(d, {
      since: a.since === undefined ? undefined : sinceMs(a.since),
      until: a.until === undefined ? undefined : sinceMs(a.until),
      syncedSince: a.synced_since === undefined ? undefined : sinceMs(a.synced_since),
      kind: a.kind,
      item: a.item,
      sentences: a.include_sentences,
      minShare: a.min_share,
      limit: a.limit,
      offset: a.offset,
    }),
  );

  // 聴く (src/server/listen/mcp.ts).
  for (const name of Object.keys(LISTEN_HANDLERS) as (keyof typeof LISTEN_HANDLERS)[]) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    tool(name, LISTEN_WRITE[name], LISTEN_HANDLERS[name] as (a: any, d: Db, origin?: string) => Promise<unknown>);
  }

  return server;
}

function videoForMcp(v: VideoSummary) {
  return {
    id: v.id,
    kind: v.kind,
    youtube_id: v.youtubeId,
    source_lang: v.sourceLang,
    source_title: v.sourceTitle,
    source_channel: v.sourceChannel,
    narrator: v.narrator,
    title: v.title,
    channel: v.channel,
    duration_s: v.durationS,
    domain: v.domain,
    stats: { coverage: v.coverage, speed: v.speed, speakers: v.speakers, difficulty: v.difficulty },
    help_s: { "3": Math.round(v.helpS["3"]), "2": Math.round(v.helpS["2"]) },
    cards_ready: v.cardsReady,
    cards_added: v.cardsAdded,
    created_at: new Date(v.createdAt).toISOString(),
    position_s: v.positionS,
    max_position_s: v.maxPositionS,
    watched_s: Math.round(v.watchedS),
    completed_at: v.completedAt ? new Date(v.completedAt).toISOString() : null,
    rating: v.rating,
    stars: v.stars,
    expires_at: new Date(v.expiresAt).toISOString(),
    expired: v.expired,
  };
}
