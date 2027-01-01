# The pipeline

**The canonical doc: every shared rule is stated here, once.** The modes are entry points into
this one pipeline. They differ at **SOURCE** (where the sentence comes from) and **WRITE** (add a
note, or update one). A mode doc holds only those differences and its own gotchas.

Every stage reads the local Tango snapshot, and nothing is written until the last script saves one
batch file, which you then apply ([tango.md](tango.md)). Take a snapshot before stage 1, and
another after every applied batch.

---

## 1 · SOURCE

Produce `{word, sentence}` pairs.

| Mode | Where the sentence comes from |
|---|---|
| video, podcast | The recording itself: transcribe, correct, split ([video-mode.md](video-mode.md), [podcast-mode.md](podcast-mode.md)) |
| topic | The **cascade** below, for a word list ([topic-mode.md](topic-mode.md)) |
| replace, leech | The **cascade**, for the card's word, excluding its current sentence ([replace-mode.md](replace-mode.md), [leech-mode.md](leech-mode.md)) |
| audiobook | The book's own sentence, unless it is too hard; then the cascade ([audiobook-mode.md](audiobook-mode.md)) |

### The sentence cascade

One engine, one source order, one ranking: `scripts/_sources.py`, `best_for_word()`.

| # | Tier | Media | Notes |
|---|---|---|---|
| 1 | **Nadeshiko** (`api.nadeshiko.co`) | image + audio | Anime and drama; carries formal and abstract words too. Needs `NADESHIKO_API_KEY` (a free account). **Without it the cascade has no pictures** |
| 2 | **sentencesearch** (`sentencesearch.neocities.org`) | audio | ~45k clean sentences in one static file, cached in `<work_dir>/cache/` for a month and searched locally |
| 3 | **kotu** (`kotu.io`) | audio | A large TV, news and audiobook corpus, live API. Substring match, so the compound filter matters here |

Each is someone else's service: follow its terms. The scripts space their requests
(`REQUEST_DELAY`) and do all words in one process; don't fire extra `curl` loops at a corpus beside
a run.

**No corpus knows what the learner knows**, so the engine adds that: every candidate is tokenized
with the same known-word machinery `analyze.py` uses and ranked by **how few OTHER content words
are unknown**. A tier that gives an i+1 sentence ends the search; a harder hit is kept while the
next tiers are asked, and the best by rank wins. See [known-words.md](known-words.md).

Dropped outright: under 10 or over 45 characters · no native audio · no image from Nadeshiko · the
target glued into a kanji compound (`攻撃抑制` for 抑制) · the word is only a character's name
(`紅葉くん`, or called out like one, `ガッツ！`; every other line of that show goes too) · inside a
misleading idiom (`聞いて呆れる`) · the word only in a bracketed caption (`（怯える声）`) · a line that
trails off on a comma or bare particle (`…彼女が`) or is cut off at either end (`…揺さぶられてい`).
The rest are ranked by *(fewest other unknowns, standalone token, closest to 22 characters)*.

**A dead tier never stops the cascade:** it logs `<tier> error: …` and the next one is tried. No
pick from any tier is a **miss**, and that is a real answer, usual for abstract, financial or
archaic words. Report misses; don't invent a sentence. A miss right after a tier error may be an
outage: try that word again later instead of retiring its card.

---

## 2 · CURATE

### 2a · Read `ai_instructions` FIRST. It overrides you.

The learner types these notes on a card while reviewing. The search scripts print a loud
`⚠ <word> — ai_instructions: …` and attach the note to the entry. **Obey it before your own judgment
or the ranking.**

| The note says | Do this |
|---|---|
| "sentence is too long", "shorter one" | Take a shorter `runner_ups[]` candidate |
| "wrong reading", "wrong sense" | Check the candidate uses the **card's** reading and sense |
| "explanation is confusing", "too hard" | Rewrite the explanation and its audio; keep the sentence |
| "the audio sounds like something else" | Re-render the explanation audio |
| "I already know this word" | Believe it, but **defer, don't destroy**: move the card to the deferred deck |

Clear the field once it is honoured, so a one-shot note doesn't fire again. Keep one that reads as a
*standing* preference ("always keep this card's sentence short"). If a note is ambiguous, leave the
card and the note alone and say what it said.

A scan sees only the notes on cards it was asked about. [Instructions mode](instructions-mode.md)
sweeps them all.

### 2b · Drop what isn't worth a card

**Three great cards beat fifteen mediocre ones.** When it is a judgment call, lean toward dropping.

- **Pop-culture proper nouns**: titles, character names, songs, idol groups. Real places and
  brands (`富士山`, `東京`) are fine.
- **Partial sentences**: ends mid-clause, or starts on a connecting particle. Drop a fragment
  **even if it has no other unknowns**; a complete sentence with one extra common word beats it.
- **Wrong reading or sense**: search matches the written form, so check words with several readings
  (熟す = こなす *handle* vs じゅくす *ripen*; 側 = そば vs がわ). No candidate with the right one is a
  miss, not a card that teaches the wrong word.
- **Prefer the usual collocation** between equally clean candidates (`株価が暴落`, `握力が落ちる`).
- **Tokenizer fragments** *(transcripts)*: mid-word cuts (`ざいって` from うざいって). Tell: no
  dictionary entry, or it starts with a particle.
- **Transcription garbage** *(transcripts)*: nonsense given the topic. Don't rescue a
  contaminated sentence.
- **Speaker labels**: subtitle lines may open with a name in brackets, `（菜緒）ただいま`. Strip the
  label from the kept text, and check the target isn't *only* inside a name: `湖` is in `亜湖`.
- **Sound-effect captions**: `（言い争う声）` describes a noise; nobody says the word.
- **Joined lines**: `（夢子）わあ〜　（芽亜里）もう帰るよ`: keep only the chunk with the target.
- **Redundant katakana compounds**: with both `アイスアメリカーノ` and `アメリカーノ`, drop the longer.

Delete the entries from the draft JSON, and print "kept N, dropped M because …".

### 2c · A dedup drop can be a card to flesh out

A word that already has a card is skipped, but a card can exist with no sentence audio: a bare
import or manual add that was never built up. `analyze.py` and `find_sentences.py` list those under
**`flesh_out`** (`{lemma, note_id}`). **Mention the list whenever it isn't empty.** To fix them, use
replace mode, including its review gate:

```bash
python3 scripts/replace_search.py --note-ids <id1,id2,…> --output flesh_out.draft.json
```

---

## 3 · EXPLAIN

For each entry, **write the Japanese explanation yourself, inline**, from the prompt in
[explanation-prompt.md](explanation-prompt.md): you have the context and the tone, and a separate
API call wouldn't.

### ⚠ Lead with the word

**Every explanation MUST begin with the target word itself.** One that opens on the definition
reads wrong *and the speech never says the headword*, which is the point of the audio.

- ✅ `やり残すは、やろうと思っていたことを途中で残してしまうことだよ。…`
- ❌ `やろうと思っていたことを途中で残してしまうことだよ。…` ← the word is never named

**Aim for about 60 Japanese characters; over 80 is refused.** The meaning, then one short line on
how this sentence uses the word. It gets read aloud.

Both rules are enforced: `push.py`, the `generate_media*` scripts and every `*_apply.py` check them
first (`_style.refuse_if_bad_explanations()`) and exit listing the offenders. The dictionary form of
an inflected card word is fine (突っ伏した → `突っ伏すは、…`), and so is an opening `「…」`.

**Write `english` in the same pass**: the explanation in English, the word in `<b>`, the sentence
quoted in 「」 and translated in `("…")`. Every write path refuses an entry without it. Shape: [english.md](english.md).

Never write a card with an empty explanation. Drop the entry from the draft instead.

---

## 4 · MEDIA

| Mode | Script | What it does |
|---|---|---|
| video | `generate_media.py` | clip + screenshot from the video, speech for the explanation |
| topic | `generate_media_bank.py` | stage the cascade's clip and image, speech for the explanation |
| podcast | `finish_episode.py` | clip + show cover |
| replace, leech, audiobook | their `*_apply.py` | the same staging, inside the write step |

Media is staged in `<work_dir>/media/<run>/` and travels inside the batch file. It stays there
after the run, so a failed apply can be retried without paying for speech twice. A picture may be
empty.

**An extension doesn't guarantee the bytes.** Phones pick a decoder by extension, so a mismatched
file is silently mute there while a desktop player copes: M4A saved as `.mp3`, or MP3 inside a
`.wav`. Every staged file goes through `_media.keep()`, which checks the bytes and renames or
transcodes. **Use its return value**, which may be a different path.

**One speed for explanation speech.** Gemini's pace drifts by about 25% even on the same text, so
each clip is measured and corrected to **6.3 morae per second** (`_speed.py`).

**One speed for teaching material.** Lessons are spoken at very different speeds, so a sentence
clip from a named *learner source* has the silence at both ends trimmed and is sped **up** to **5.2
morae per second**, pitch kept, at most 1.5x. Nothing is ever slowed, and native content is never
touched.

- **Who counts:** `config.json` → `learner_sources`, by `source_url` substring or tag. Ask before
  adding one.
- **New cards:** `generate_media.py --learner-speed auto|on|off`. `auto` reads the config; use `on`
  for a teaching channel whose URL can't identify it. The card is tagged `speed::learner`.
- **Existing cards:** `speed_fix.py --drafts '<glob>'` reprocesses clips still staged on disk.

**Rate limits.** Gemini's free tier allows about 10 requests a minute. `generate_media.py` runs 3 at
a time, `generate_media_bank.py` 2 (`SM_TTS_CONCURRENCY`), and both back off on 429.

**Speech failures.** Scripts refuse to start without a usable `GEMINI_API_KEY`. After that, when a
single clip fails in replace, leech or audiobook mode, the text still lands, the audio field stays
empty, and the script names the card. Fill it later with [audio mode](audio-mode.md).

Files a card stops pointing at stay in storage until Tango's `delete_unreferenced_media` is run.

---

## 5 · WRITE

### New cards: video, topic

```bash
python3 scripts/push.py --draft <draft.json> --queue front|back
python3 scripts/tango.py apply <the batch it names>
```

`push.py` saves one batch beside the draft, leaving out any word whose (word_form, reading) is
already in the snapshot (`duplicates`). `--queue` is stage 7's answer: ask **before** this, so the
cards and their queue position land together.

### Existing cards: replace, leech, audiobook

The apply script overwrites fields in place. Replace and leech **archive the old sentence** first,
newest on top, in `previous_versions`:

```html
<div class="sm-prev" data-archived="2027-01-31">傘がないので雨宿りしています</div>
```

Re-running a replace or leech draft on a fresh snapshot is safe: a card that already has the new
sentence is skipped.

### Tags

- **the i-level**, `i1`, `i2`, …, on every card; setting it clears the old one.
- **a kind tag** on cards made here: `claude-sentence-mining` (video, podcast) or
  `claude-sentence-bank` (from a word list).
- `tts::<model>` with explanation speech.

Other context (speaker, source id, date) stays in the draft JSON, because it clutters the tag list
without helping study. Podcast mode's episode tag is the one exception.

There is no "done" tag for audiobook mode: a card is done when its *fields* are, which the scan
checks. A marker tag would drift from that.

### Approval gates: deliberately uneven

| Mode | Gate | Why |
|---|---|---|
| video, topic, podcast | **none**: build the batch and apply it | New cards are additive, and bad ones are easy to delete in review |
| audiobook | **none** | Nothing is destructive; at worst a card changes deck |
| instructions | **none** | The learner asked for it on the card. A new **sentence** takes replace mode's gate |
| **replace, leech** | **always** | They **overwrite cards already studied** and reset their scheduling. Show the `--dry-run` table and wait for a clear yes |

If the learner said "draft only" or "let me review first", stop after the draft: show the summary
and wait for "push", "drop 3 and 7", "another sentence for X" (see `runner_ups[]`).

---

## 6 · ROUTE

| Situation | Destination |
|---|---|
| **i+1**: the target is the only unknown | `decks.main`, normal daily review |
| **i+2 or higher** | `decks.deferred`, unsuspended, to be learned later. Falls back to `main` if unset |
| **The target is already known** | audiobook mode defers it; topic mode warns and still builds the card. **Never a suspend** |
| **A replace-mode miss**: no usable sentence anywhere | **Retired**: tagged `not-worth-learning`, suspended, flag cleared, so it stops coming back every run. `--keep-misses` leaves it alone; `--confirm-delete` deletes it |

### The diff sequences cards. It never judges their worth.

**Never suspend a card, and never tag one `not-worth-learning`, because the diff says the word is
known.** A card the learner made is a card they want. The diff only hints at *when* to show it, and
it is sometimes wrong: a card deferred by mistake is easy to move back, a suspended one vanishes
silently. Retiring a miss is different: that card was already flagged as broken, and nothing can
fix it.

**Never use the mature-kanji-stem shortcut to decide that a TARGET word is known.** Inside a sentence
a false "known" costs one candidate. On a target it buries a wanted card, and it misfires
constantly: 突っ伏す shares 突 with 突然. `audiobook_scan.py` and `find_sentences.py` require an exact
word or spelling-variant match. Keep it that way.

### Rehabilitation (replace, leech)

A card with a fresh sentence should be **learned again cleanly**: remove the `leech` tag →
unsuspend → `forget_cards` with `reset_counts` (back to new, reps and lapses zeroed, or it becomes a
leech again too soon) → **front of the new queue** (a forgotten card goes to the back, behind every
unseen card, so without this "rehabilitated" means "buried") → clear the input flag (replace only).

`replace_apply.py --rehab-flag N` does this for a flagged set without changing any field.

---

## 7 · QUEUE · ask front or back, every mode, every time

**A card that never surfaces is not a finished card.** New cards land at the **back** of the main
deck's new queue: behind 1,000 others at 10 a day, that is 100 days away. Reporting "pushed 47 cards"
without saying so is misleading.

So **always ask: front or back of the queue?** Don't pick for the learner, even for one card. For new
cards, ask before `push.py`. For existing cards, ask after the apply, take a snapshot, and run
`queue_cards.py`.

| Option | Command | What happens |
|---|---|---|
| **Front** | `push.py … --queue front` · `queue_cards.py … --front` | Next in line, at the deck's normal new cards per day |
| **Back** | `push.py … --queue back` · `queue_cards.py … --back` | Left at the back; `queue_cards.py` reports the position |

Put real numbers in the question: how many new cards are ahead (`queue_cards.py --dry-run`) and
today's new intake (`get_stats` → `due_today.new`). How many new cards a day is the learner's own
setting; no tool changes it, so don't suggest you will.

Only main-deck cards are ever queued forward. Deferred cards are above i+1 on purpose, and both
scripts skip them, as `queue_cards.py` skips suspended cards.

### "I want them today": fail them

The front of the queue still waits behind due reviews and the daily limit. For cards to come up
**now**, call `fail_cards({ note_ids })`: it acts like pressing Again. New cards go into learning,
review cards into relearning with a lapse, all due at once, ahead of everything, in the order given.
A later call goes in front of an earlier one.

- Replace and leech mode end by resetting cards to new, so fail them again *after* that batch.
- Failing a mature card costs a lapse and a shorter interval. To bring a known word forward use
  `set_due({ note_ids, days: 0 })`, which keeps its interval.
- Move a deferred card to the main deck first (`move_cards`).

### "Too many today", "give me more today"

- **Thin:** keep the learning cards and the reviews with the **shortest** intervals, which a delay
  hurts most. Spread the rest over the next 7 days with `set_due({ note_ids, days: 1..7 })`,
  longest intervals furthest out. Say how much heavier that makes the week.
- **More:** `set_due({ note_ids, days: 0 })` on main-deck reviews due in the next 1 to 3 days,
  shortest interval first, skipping interval 1 (learned today). For a second pull the same day,
  leave out the first pull's cards: they were just reviewed and would be picked straight back up.

### Audit what is due

`python3 scripts/queue_audit.py` (full snapshot) lists main-deck cards due today with no explanation,
English, or audio. Old imports reach the queue bare. Run it after changing the queue, and fix what
it finds through replace mode.

---

## 8 · Cleanup

Leave videos, drafts and JSON files in the work dir, so a run can be repeated or checked. Delete
them only when asked.
