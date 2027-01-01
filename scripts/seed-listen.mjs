#!/usr/bin/env node
// `pnpm seed:listen`: put the 聴く fixture book into the LOCAL database, so `pnpm preview` shows a working Listen tab.
//
//   pnpm seed:listen        (then `pnpm preview` and open http://localhost:8788/listen)
//
// 1. Applies Tango's migrations to the local D1.
// 2. An empty Tango database gets the minimum a fresh Tango needs (crt_ms, a deck config, a "Main" deck), as seed:watch.
// 3. Replaces the fixture book (tests/fixtures/listen/book.json, slug fixture-listen-001) in it:
//    book, chapter, sentences, words; puts its mp3 into the local tango-audiobooks bucket; seeds cached explanations
//    for a few words (so tapping them works without Workers AI) and English for two of its three sentences; and a podcast show with it.
// Running it again resets the fixture book (its highlights, progress and takes go with it). Local only: --local everywhere.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FIX = path.join(ROOT, "tests/fixtures/listen");
const WRANGLER = path.join(ROOT, "node_modules/.bin/wrangler");
const wrangler = (args) => execFileSync(WRANGLER, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const tmp = mkdtempSync(path.join(tmpdir(), "seed-listen-"));
let n = 0;
/** Runs SQL (one or more statements) against a local D1 and returns the last statement's rows. */
const sql = (dbName, text) => {
  const file = path.join(tmp, `q${n++}.sql`);
  writeFileSync(file, text);
  const out = wrangler(["d1", "execute", dbName, "--local", "--json", "--file", file]);
  const parsed = JSON.parse(out.slice(out.indexOf("[")));
  return parsed[parsed.length - 1]?.results ?? [];
};
const q = (s) => (s === null || s === undefined ? "NULL" : typeof s === "number" ? String(s) : `'${String(s).replaceAll("'", "''")}'`);

const fixture = JSON.parse(readFileSync(path.join(FIX, "book.json"), "utf8"));
const { book } = fixture;

console.log("== Local D1 migrations");
wrangler(["d1", "migrations", "apply", "tango", "--local"]);

if (!sql("tango", "SELECT count(*) AS n FROM decks")[0].n) {
  console.log("== Empty Tango database: adding a Main deck");
  const fsrs = JSON.stringify([0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]);
  sql(
    "tango",
    [
      "INSERT OR IGNORE INTO settings (key, value_json) VALUES ('crt_ms', '1698001200000');",
      `INSERT OR IGNORE INTO deck_configs (id, name, new_per_day, reviews_per_day, learn_steps_json, relearn_steps_json, desired_retention, fsrs_params_json, max_interval, leech_threshold, updated_at) VALUES ('dc_local', 'Default', 20, 9999, '[1,10]', '[10]', 0.9, '${fsrs}', 36500, 8, ${Date.now()});`,
      "INSERT OR IGNORE INTO decks (id, name, config_id, position) VALUES ('d_local_main', 'Main', 'dc_local', 0);",
    ].join("\n"),
  );
}

console.log(`== Fixture book ${book.slug}`);
const old = sql("tango", `SELECT id FROM books WHERE slug = ${q(book.slug)}`)[0];
if (old) {
  const oldTracks = sql("tango", `SELECT id FROM tracks WHERE book_id = ${old.id}`).map((r) => r.id);
  sql(
    "tango",
    [
      `DELETE FROM highlights WHERE book_id = ${old.id};`,
      `DELETE FROM shadowing_recordings WHERE track_id IN (SELECT id FROM tracks WHERE book_id = ${old.id});`,
      `DELETE FROM track_playback_progress WHERE book_id = ${old.id};`,
      `DELETE FROM tracks WHERE book_id = ${old.id};`,
      `DELETE FROM books WHERE id = ${old.id};`,
    ].join("\n"),
  );
  if (oldTracks.length) sql("tango", `DELETE FROM listen_translations WHERE track_id IN (${oldTracks.join(",")}); DELETE FROM listen_cards WHERE book_id = ${old.id}; DELETE FROM listen_books WHERE book_id = ${old.id};`);
}

const audioPath = `audiobooks/${book.shelf}/${book.slug}`;
const bookId = sql(
  "tango",
  `INSERT INTO books (slug, title, author, audio_path, shelf) VALUES (${q(book.slug)}, ${q(book.title)}, ${q(book.author)}, ${q(audioPath)}, ${q(book.shelf)}) RETURNING id;`,
)[0].id;

for (const [i, t] of fixture.tracks.entries()) {
  const key = `audio/${book.slug}/${t.filename}`;
  const file = path.join(FIX, t.filename);
  const size = readFileSync(file).byteLength;
  wrangler(["r2", "object", "put", `tango-audiobooks/${key}`, "--local", "--file", file, "--content-type", "audio/mpeg"]);
  const wordCount = t.sentences.reduce((s, x) => s + x.words.length, 0);
  const trackId = sql(
    "tango",
    `INSERT INTO tracks (book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, size_bytes, uploaded, is_available, status, word_count, segmentation_version)
     VALUES (${bookId}, ${i}, ${q(t.filename)}, ${q(t.title)}, ${t.duration_ms}, ${q(key)}, ${q(`${audioPath}/${t.filename}`)}, ${size}, 1, 1, 'completed', ${wordCount}, 4) RETURNING id;`,
  )[0].id;
  const stmts = [];
  t.sentences.forEach((s, si) => {
    stmts.push(`INSERT INTO sentences (track_id, sentence_index, text, start_ms, end_ms) VALUES (${trackId}, ${si}, ${q(s.text)}, ${s.start_ms}, ${s.end_ms});`);
  });
  let wi = 0;
  t.sentences.forEach((s, si) => {
    for (const w of s.words) {
      stmts.push(
        `INSERT INTO words (track_id, sentence_id, word_index, text, start_ms, end_ms) VALUES (${trackId}, (SELECT id FROM sentences WHERE track_id = ${trackId} AND sentence_index = ${si}), ${wi++}, ${q(w.text)}, ${w.start_ms}, ${w.end_ms});`,
      );
    }
  });
  sql("tango", stmts.join("\n"));

  if (i === 0) {
    const now = Date.now();
    const tr = Object.entries(fixture.translations).map(
      ([si, en]) => `INSERT OR REPLACE INTO listen_translations (track_id, sentence_index, en, ja, updated_at) VALUES (${trackId}, ${si}, ${q(en)}, ${q(t.sentences[Number(si)].text)}, ${now});`,
    );
    sql("tango", tr.join("\n"));
    const ex = fixture.explanations.map((e) => {
      const sentence = t.sentences.find((s) => s.words.some((w) => w.text === e.word))?.text ?? "";
      const result = JSON.stringify({ wordForm: e.word, reading: e.reading, dictionaryForm: e.dictionaryForm, definitionEn: e.definitionEn, explanationJa: e.explanationJa, contextEn: e.contextEn });
      return `INSERT OR REPLACE INTO explanation_cache (cache_key, model, provider_version, word, sentence, result_json) VALUES (${q(`fixture:${e.word}`)}, 'fixture', 'fixture:prompt-v1', ${q(e.word)}, ${q(sentence)}, ${q(result)});`;
    });
    sql("tango", ex.join("\n"));
  }
  console.log(`   track ${trackId}: ${t.title}, ${t.sentences.length} sentences, ${wordCount} words, ${size} bytes of mp3`);
}

// A podcast show (docs/MCP.md, "Podcasts") with one ready episode (the book's first chapter again), one waiting to be
// added and one that failed. It is not followed, so the daily run never asks for its feed, which does not exist.
const SHOW = "podcast-fixture-001";
const t0 = fixture.tracks[0];
const oldShow = sql("tango", `SELECT id FROM books WHERE slug = ${q(SHOW)}`)[0];
if (oldShow) {
  sql("tango", `DELETE FROM podcasts WHERE book_id = ${oldShow.id}; DELETE FROM podcast_episodes WHERE book_id = ${oldShow.id}; `);
  sql("tango", `DELETE FROM highlights WHERE book_id = ${oldShow.id}; DELETE FROM track_playback_progress WHERE book_id = ${oldShow.id}; DELETE FROM tracks WHERE book_id = ${oldShow.id}; DELETE FROM books WHERE id = ${oldShow.id};`);
}
const showId = sql("tango", `INSERT INTO books (slug, title, author, audio_path, shelf) VALUES (${q(SHOW)}, 'テスト番組', 'Tango fixture', ${q(`audiobooks/library/${SHOW}`)}, 'library') RETURNING id;`)[0].id;
const dayAgo = (n) => Date.now() - n * 86_400_000;
const audioKey = `audio/${SHOW}/1.mp3`;
wrangler(["r2", "object", "put", `tango-audiobooks/${audioKey}`, "--local", "--file", path.join(FIX, t0.filename), "--content-type", "audio/mpeg"]);
const epTrack = sql(
  "tango",
  `INSERT INTO tracks (book_id, sort_index, filename, title, duration_ms, audio_key, file_rel_path, size_bytes, uploaded, is_available, status, word_count, segmentation_version)
   VALUES (${showId}, ${Math.floor(dayAgo(3) / 1000)}, '1.mp3', '第3回 コンビニ', ${t0.duration_ms}, ${q(audioKey)}, ${q(`audiobooks/library/${SHOW}/1.mp3`)}, ${readFileSync(path.join(FIX, t0.filename)).byteLength}, 1, 1, 'completed', 0, 4) RETURNING id;`,
)[0].id;
sql("tango", t0.sentences.map((s, i) => `INSERT INTO sentences (track_id, sentence_index, text, start_ms, end_ms) VALUES (${epTrack}, ${i}, ${q(s.text)}, ${s.start_ms}, ${s.end_ms});`).join("\n"));
let ew = 0;
sql("tango", t0.sentences.flatMap((s, i) => s.words.map((w) => `INSERT INTO words (track_id, sentence_id, word_index, text, start_ms, end_ms) VALUES (${epTrack}, (SELECT id FROM sentences WHERE track_id = ${epTrack} AND sentence_index = ${i}), ${ew++}, ${q(w.text)}, ${w.start_ms}, ${w.end_ms});`)).join("\n"));
const firstLine = t0.sentences[0].text;
const readings = [["前", "まえ"], ["道", "みち"], ["朝", "あさ"], ["光", "ひかり"], ["流", "なが"]].filter(([k]) => firstLine.includes(k)).map(([k, r]) => [firstLine.indexOf(k), 1, r]);
const episode = (n, title, daysOld, state, extra = "NULL, NULL") =>
  `INSERT INTO podcast_episodes (book_id, guid, title, audio_url, published_at, duration_ms, state, error, track_id) VALUES (${showId}, 'fixture-${n}', ${q(title)}, 'https://podcast.invalid/${n}.mp3', ${dayAgo(daysOld)}, ${t0.duration_ms}, ${q(state)}, ${extra});`;
sql(
  "tango",
  [
    `INSERT INTO podcasts (book_id, feed_url, followed, followed_at, checked_at) VALUES (${showId}, 'https://podcast.invalid/feed', 0, ${dayAgo(1)}, 9999999999999);`,
    episode(3, "第3回 コンビニ", 3, "ready", `NULL, ${epTrack}`),
    episode(2, "第2回 駅", 10, "none"),
    episode(1, "第1回 はじめに", 17, "failed", "'The transcription failed', NULL"),
    `INSERT OR REPLACE INTO listen_furigana (track_id, lines_json, updated_at) VALUES (${epTrack}, ${q(JSON.stringify([{ i: 0, ja: firstLine, r: readings }]))}, ${Date.now()});`,
    `DELETE FROM listen_translations WHERE track_id = ${epTrack};`,
  ].join("\n"),
);
console.log(`   podcast ${showId}: テスト番組, 1 ready episode (track ${epTrack})`);
console.log(`Done: book ${bookId}. \`pnpm preview\`, then open http://localhost:8788/listen`);
