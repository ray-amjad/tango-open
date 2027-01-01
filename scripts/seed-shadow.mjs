#!/usr/bin/env node
// `pnpm seed:shadow`: put Shadow mode fixtures into the LOCAL instance, so `pnpm preview` shows Practice, Revisit and a
// session with something in them. Local only: it writes .wrangler/state through wrangler, never Cloudflare.
//
//   pnpm seed:shadow            (works with or without `pnpm preview` running; reload the page afterwards)
//
// It applies the D1 migrations locally, gives an empty database a Main and a Mined deck (a database with decks, e.g.
// after `pnpm import:local`, keeps its own and gets the fixtures in its first two), and adds 12 known cards (review,
// interval ≥ 7 days) with a short tone as their sentence audio, then:
//   - 2 sentences back on Revisit today (one Claude flagged, with feedback), 2 coming back later,
//   - 1 graduated ("Got it"), 1 skipped "too hard" and 1 skipped "bad audio" (for list_shadow_marks),
//   - the rest Fresh.
// Running it again replaces every fixture (ids start n_seedsh_ / c_seedsh_ / rec_seedsh_). Nothing else is touched.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WRANGLER = path.join(ROOT, "node_modules/.bin/wrangler");
const BUCKET = "tango-media";
const DAY = 86_400_000;
const wrangler = (args) => execFileSync(WRANGLER, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const sql = (command) => {
  const out = wrangler(["d1", "execute", "tango", "--local", "--json", "--command", command]);
  return JSON.parse(out.slice(out.indexOf("["))).flatMap((r) => r.results ?? []);
};
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replaceAll("'", "''")}'`);
const put = (key, file, type) => wrangler(["r2", "object", "put", `${BUCKET}/${key}`, "--file", file, "--content-type", type, "--local"]);

console.log("== Local D1 migrations");
wrangler(["d1", "migrations", "apply", "tango", "--local"]);

if (!sql("SELECT count(*) AS n FROM decks")[0].n) {
  console.log("== Empty database: adding Main and Mined decks");
  const fsrs = JSON.stringify([0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542]);
  sql(
    [
      "INSERT OR IGNORE INTO settings (key, value_json) VALUES ('crt_ms', '1698001200000')",
      `INSERT OR IGNORE INTO deck_configs (id, name, new_per_day, reviews_per_day, learn_steps_json, relearn_steps_json, desired_retention, fsrs_params_json, max_interval, leech_threshold, updated_at) VALUES ('dc_local', 'Default', 20, 9999, '[1,10]', '[10]', 0.9, '${fsrs}', 36500, 8, ${Date.now()})`,
      "INSERT OR IGNORE INTO decks (id, name, config_id, position) VALUES ('d_local_main', 'Main', 'dc_local', 0), ('d_local_mined', 'Mined', 'dc_local', 1)",
    ].join("; "),
  );
}
const decks = sql("SELECT id FROM decks ORDER BY position, id LIMIT 2").map((r) => r.id);
const deckOf = (i) => decks[i % decks.length];
const crt = Number(JSON.parse(sql("SELECT value_json FROM settings WHERE key = 'crt_ms'")[0]?.value_json ?? "1698001200000"));
const now = Date.now();
const today = Math.floor((now - crt) / DAY);
/** Noon (Japan) `n` days ago: well clear of the 04:00 rollover. */
const daysAgo = (n) => crt + (today - n) * DAY + 8 * 3600_000;

// [word, reading, sentence (word in <b>), English, pitch accent]
const NOTES = [
  ["気にする", "きにする", "そんなに<b>気にし</b>なくてもいいんじゃない？", "You don't have to worry about it that much, do you?", 0],
  ["考える", "かんがえる", "ちょっと<b>考え</b>させてもらえますか。", "Could you let me think about it for a bit?", 4],
  ["結局", "けっきょく", "それって<b>結局</b>どういうこと？", "So what does that actually mean in the end?", 0],
  ["言われてみれば", "いわれてみれば", "<b>言われてみれば</b>そうかもしれないね。", "Now that you mention it, you might be right.", 0],
  ["何とか", "なんとか", "まあ、<b>何とか</b>なるでしょ。", "Well, it'll work out somehow.", 1],
  ["締め切り", "しめきり", "<b>締め切り</b>に間に合うかどうか、正直微妙です。", "Honestly, it's touch and go whether I'll make the deadline.", 0],
  ["わざわざ", "わざわざ", "<b>わざわざ</b>来てくれてありがとう。", "Thanks for going out of your way to come.", 1],
  ["相変わらず", "あいかわらず", "<b>相変わらず</b>忙しそうだね。", "You look as busy as ever.", 0],
  ["とりあえず", "とりあえず", "<b>とりあえず</b>ビールで乾杯しよう。", "Let's start with a beer and a toast for now.", 3],
  ["せっかく", "せっかく", "<b>せっかく</b>だから、もう少しゆっくりしていけば？", "Since you're here anyway, why not stay a bit longer?", 0],
  ["なるほど", "なるほど", "<b>なるほど</b>、そういう考え方もあるのか。", "I see, so there's that way of thinking about it too.", 0],
  ["案外", "あんがい", "やってみたら<b>案外</b>簡単だった。", "When I tried it, it was surprisingly easy.", 1],
];
const SMALL = "ゃゅょぁぃぅぇぉャュョァィゥェォ";
const morae = (r) => [...r].reduce((m, ch) => (SMALL.includes(ch) && m.length ? [...m.slice(0, -1), m[m.length - 1] + ch] : [...m, ch]), []);

// Tone audio: the native sentence (1.2–2.4 s) and a take (opus webm, so the browser can play "Last time").
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tango-seed-shadow-"));
const ff = (args) => execFileSync("ffmpeg", ["-loglevel", "error", "-y", ...args]);
console.log("== Audio: 12 sentences and the kept takes (local R2)");
NOTES.forEach((_, i) => {
  const f = path.join(dir, `s${i}.mp3`);
  ff(["-f", "lavfi", "-i", `sine=frequency=${330 + i * 20}:duration=${1.2 + (i % 4) * 0.4}`, "-ac", "1", "-b:a", "64k", f]);
  put(`media/seedsh_${i}.mp3`, f, "audio/mpeg");
});
const take = path.join(dir, "take.webm");
ff(["-f", "lavfi", "-i", "sine=frequency=520:duration=1.6", "-ac", "1", "-c:a", "libopus", "-b:a", "32k", take]);

const id = (i) => `n_seedsh_${i}`;
// Kept takes: [note, days ago, {drill, feedback}] → Revisit. Ladder: 1 take → +1 day, 2 → +4, 3 → +10, 4+ → +30; flagged → +1.
const TAKES = [
  [0, 3, {}],
  [1, 6, { feedback: "Rhythm fine; させて was rushed." }],
  [1, 2, { drill: true, feedback: "Pitch drop on 考え came late. Try 0.75× once, then 1×." }],
  [2, 5, { feedback: "Good. 結局 could start higher." }],
  [2, 1, {}],
  [3, 15, { feedback: "Close to native." }],
  [3, 12, {}],
  [3, 2, {}],
  [4, 2, { feedback: "Graduated material." }],
];
const BACK_TODAY = [0, 1]; // 1 take 3 days ago; flagged 2 days ago. 2 (2 takes, 1 day ago) and 3 (3 takes) come back later.
const MARKS = [
  [4, "graduated", null],
  [5, "too_hard", crt + (today + 14) * DAY],
  [6, "bad_audio", null], // what list_shadow_marks returns by default
];

const stmts = [
  "DELETE FROM recordings WHERE id LIKE 'rec_seedsh_%'",
  "DELETE FROM shadow_marks WHERE note_id LIKE 'n_seedsh_%'",
  "DELETE FROM cards WHERE id LIKE 'c_seedsh_%'",
  "DELETE FROM notes WHERE id LIKE 'n_seedsh_%'",
];
NOTES.forEach(([word, reading, sentence, english, accent], i) => {
  const pitch = JSON.stringify({ reading, morae: morae(reading), accents: [accent], source: "kanjium" });
  stmts.push(
    `INSERT INTO notes (id, word_form, reading, sentence, english, sentence_audio_key, pitch_json, tags_json, created_at, updated_at) VALUES (${[id(i), word, reading, sentence, `<p>${english}</p>`, `media/seedsh_${i}.mp3`, pitch, '["seed::shadow"]', now, now].map(q).join(", ")})`,
    `INSERT INTO cards (id, note_id, deck_id, type, queue, due_day, interval_days, stability, reps, updated_at) VALUES (${[`c_seedsh_${i}`, id(i), deckOf(i), "review", "review", today + 5 + i, 8 + i * 3, 10 + i * 3, 6, now].map(q).join(", ")})`,
  );
});
TAKES.forEach(([n, ago, f], k) => {
  const at = daysAgo(ago) + k;
  const key = `rec/SEEDSH${k}.webm`;
  put(key, take, "audio/webm");
  const reviewed = f.feedback || f.drill ? at + 3600_000 : null;
  stmts.push(
    `INSERT INTO recordings (id, note_id, key, content_type, bytes, duration_ms, take, speed, mode, source, created_at, feedback_text, feedback_tags_json, drill, reviewed_at) VALUES (${[`rec_seedsh_${k}`, id(n), key, "audio/webm", fs.statSync(take).size, 1600, 1, 1, "overlap", "fresh", at, f.feedback ?? "", f.drill ? '["pitch"]' : "[]", f.drill ? 1 : 0, reviewed].map(q).join(", ")})`,
  );
});
for (const [n, kind, until] of MARKS) stmts.push(`INSERT INTO shadow_marks (note_id, kind, until_at, created_at) VALUES (${[id(n), kind, until, now].map(q).join(", ")})`);
console.log("== Notes, cards, takes and marks (local D1)");
sql(stmts.join("; "));
fs.rmSync(dir, { recursive: true, force: true });

console.log(
  `Done: ${NOTES.length} known cards in ${decks.length} deck(s). Revisit: ${BACK_TODAY.length} back today, 2 coming back, 1 graduated, 2 skipped (too hard, bad audio). ` +
    `Fresh: ${NOTES.length - 7}. Open http://localhost:8788/shadow (sign in with local-dev-password).`,
);
