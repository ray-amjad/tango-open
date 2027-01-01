---
name: sentence-mining
description: Build and maintain Japanese sentence-mining flashcards in Tango. Modes - video (YouTube, Instagram, TikTok, X or a local file into cards), topic (describe a theme, or paste a word list), replace (a better sentence for an existing card), leech (cards that keep failing), audiobook (bring an external tool's cards up to house style), instructions (act on notes typed into a card's ai_instructions), podcast (an RSS back catalogue, resumable), audio (missing explanation speech), setup. Words are picked by an i+1 diff against what the learner already knows; every card gets native audio, a short Japanese explanation and its English version. Use for a Japanese video URL, a list of Japanese words, "mine this video", "make cards from", "find sentences for", "I keep forgetting <word>", "what words am I missing for <topic>", "find a better sentence", "fix my flagged cards", "fix my leeches", "check the notes on my cards", "generate the audio", "set up sentence mining", or /sentence-mining.
---

# Sentence Mining

**There is one pipeline. The modes are entry points into it.** They differ at two stages:
where the sentence comes from (SOURCE) and whether a card is added or updated (WRITE).
Everything else is shared and written down once, in **[references/pipeline.md](references/pipeline.md)**.

```
  video · topic · replace · leech · audiobook · instructions · podcast
                              │
    ┌─────────────────────────▼──────────────────────────────────────┐
    │  1 SOURCE   ◀── the modes differ here                           │
    │  2 CURATE       ai_instructions first, then drop the junk       │
    │  3 EXPLAIN      house style: LEAD WITH THE WORD                 │
    │  4 MEDIA        clip + image + speech, staged on disk           │
    │  5 WRITE    ◀── the modes differ here (add vs update)           │
    │  6 ROUTE        i+1 → main · above i+1 → deferred               │
    │  7 QUEUE        ask: front or back of the queue?                │
    └─────────────────────────┬──────────────────────────────────────┘
                              ▼
                     Tango (one batch per run)
```

**The known-word diff decides *sequencing* (see it later), never *worth*.** It never suspends a
card or tags it `not-worth-learning`; see [pipeline.md §ROUTE](references/pipeline.md#6--route).

**Deletion is rare and gated.** Leech mode deletes a card that keeps failing and has no usable
sentence in any corpus; replace mode can do the same when asked. Neither fires without
`--confirm-delete`, passed only after the learner has read the table. Tango soft-deletes: the
note is hidden and its card suspended, fields and history are kept.

Once you know the mode, read pipeline.md, then that mode's reference, which covers only its own
SOURCE/WRITE steps and gotchas. A rule missing from a mode doc is in pipeline.md.

## Step 0: ask which mode, every launch

Open by asking, with your question tool if you have one (`AskUserQuestion` in Claude Code),
even when the request looks clear. People often start with a half-formed idea, the menu is how
they decide, and a wrong guess costs API calls and cards before anyone notices. Put the mode the
input implies first and say why ("looks like a YouTube URL, so video mode"). If the learner
already named the mode and the target, that is the answer: skip the question.

| Mode | Input | What it does | Reference |
|---|---|---|---|
| video | URL or local file | transcribe → i+1 diff → **new** cards | [video-mode.md](references/video-mode.md) |
| topic | a theme, or a word list | brainstorm → gap check → pick list → cascade → **new** cards | [topic-mode.md](references/topic-mode.md) |
| replace | flagged cards, "find a better sentence" | swap in a better sentence, **in place** | [replace-mode.md](references/replace-mode.md) |
| leech | `leech` tag **and still failing** | fresh sentence + full rehab; untag the recovered | [leech-mode.md](references/leech-mode.md) |
| audiobook | cards tagged `audiobook` by another tool | bring them up to house standard | [audiobook-mode.md](references/audiobook-mode.md) |
| instructions | notes typed into `ai_instructions` | do what the note says, **then clear it** | [instructions-mode.md](references/instructions-mode.md) |
| podcast | an RSS back catalogue | resumable, episode by episode → **new** cards | [podcast-mode.md](references/podcast-mode.md) |
| audio | cards with no explanation speech | fill it **just in time**, soonest due first, to a budget | [audio-mode.md](references/audio-mode.md) |
| setup | first run, no `config.json` | write the per-user config | [setup.md](references/setup.md) |

### Telling them apart

- **Create or fix?** No card for the word yet → video or topic. A card exists and should be
  better → replace, leech or audiobook. `I keep forgetting X` with no card is topic; `the
  sentence on my X card is a fragment` is replace.
- **Replace or leech?** Same sentence swap. In replace the learner noticed (usually flag 1); in
  leech the scheduler did, by counting lapses, and the treatment is heavier. The `leech` tag alone
  is the wrong selector: nothing removes it, so leech mode filters by current interval.
- **Replace or audiobook?** Replace fixes a bad sentence. Audiobook fixes cards that never went
  through this skill: explanation, speech and i+1 routing.
- **Instructions** is selected by the field, not the defect: read the note, then use whichever
  tool it calls for.
- **Audio** writes one field and never touches the sentence, picture or scheduling.

### Flags are an input queue

`config.json` → `flags` records what each colour means to the learner, with an `ignore` bit.
Usual meanings: flag 1 = triage (something is wrong; look before assuming a sentence swap),
flag 2 = flesh out a bare card. A flag marked `ignore` is a record (say, words from a lesson):
`replace_search.py --flag N` and `replace_apply.py --rehab-flag N` refuse it, and
`--force-ignored-flag` is only for when the learner asks for exactly that.

## Before anything else

1. **Setup.** No `config.json` → do [setup mode](references/setup.md) first, then the request.
2. **Take a snapshot.** Every script reads a local copy of the collection and writes a batch file;
   read [references/tango.md](references/tango.md) once per session.
   ```bash
   python3 <skill-dir>/scripts/tango.py snapshot        # --lean is enough for a pure video/topic mine
   ```
   Take a new one after every applied batch.
3. **Three launch checks**, each a quick local read. Mention anything they find, even if the
   learner came for something else: nothing else looks for these.
   ```bash
   python3 <skill-dir>/scripts/instructions_scan.py         # notes waiting on cards
   python3 <skill-dir>/scripts/audiobook_scan.py --groups   # needs_work > 0
   python3 <skill-dir>/scripts/leech_scan.py --summary      # struggling > 0
   ```

## Requirements

- macOS, Linux or WSL with Python 3.10+, `curl` and `ffmpeg` (with `ffprobe`); `yt-dlp` for video mode.
- Python packages: `requirements.txt`, in a virtual environment or however the learner prefers.
  Run the scripts with that Python.
- Keys, from the environment or a git-ignored `<skill-dir>/.env` (copy `.env.example`):

  | Key | Needed for |
  |---|---|
  | `TANGO_URL`, `TANGO_MCP_TOKEN` | the scripts' direct connection to Tango (or use the `tango` MCP server by hand) |
  | `GEMINI_API_KEY` | explanation speech, every mode |
  | `ASSEMBLYAI_API_KEY` | transcription: video and podcast modes |
  | `NADESHIKO_API_KEY` | optional: the cascade's only tier with pictures |

  A missing key stops the script with its name. Don't switch to another service without asking,
  and never print a key or paste one into the chat.

**Other people's services.** Nadeshiko, sentencesearch, kotu, AssemblyAI, Gemini, and the sites
yt-dlp downloads from each have their own terms, and the videos, audio and subtitles belong to
their owners. Following those terms and the local copyright law is the user's job. Keep mined
cards for private study, and don't publish the clips.

## Scripts

All in `scripts/`; each has `--help` or a usage note at the top.

| Script | Stage | Purpose |
|---|---|---|
| `setup.py` | setup | `--probe` decks, tools, packages, keys · `--validate` config.json |
| `tango.py` | all | `snapshot`, `apply <batch>`, `call <tool>`, `status`; `pull`/`put`/`results` when the agent calls the tools itself |
| `analyze.py` | SOURCE | video, podcast: transcript → i+1 candidates, deduped against the collection |
| `transcribe.py` | SOURCE | AssemblyAI transcription; `--no-diarization` for a single speaker |
| `gap_check.py` | SOURCE | topic: a brainstormed pool → have / missing, with spelling-variant and phrase flags |
| `find_sentences.py` | SOURCE | topic: word list → cascade → new-card candidates |
| `replace_search.py` | SOURCE | replace: target cards (flag, note, ids, words) → cascade → draft |
| `leech_scan.py` | SOURCE | leech: struggling vs recovered, defects, a fresh sentence each |
| `audiobook_scan.py` | SOURCE | audiobook: `--groups` by book; defects, i-level and route per card |
| `instructions_scan.py` | SOURCE | instructions: every card with a note, plus checkable facts about it |
| `generate_media.py` | MEDIA | video: clip + screenshot + explanation speech |
| `generate_media_bank.py` | MEDIA | topic: the cascade's clip and image + explanation speech |
| `push.py` | WRITE | draft → batch of new cards, `--queue front\|back` |
| `replace_apply.py` | 4-6 | replace: archive, overwrite, route, rehabilitate. `--dry-run` is the gate |
| `leech_apply.py` | 4-6 | leech: untag, swap, defer, delete gate. `--dry-run` first |
| `audiobook_apply.py` | 4-6 | audiobook: speech, explanation, tags, route |
| `instructions_apply.py` | 4-6 | instructions: act, then clear the note |
| `queue_cards.py` | QUEUE | move existing new cards to the front, or report where they sit |
| `queue_audit.py` | QUEUE | cards due today that are missing an explanation, English or audio |
| `audio_fill.py` | audio | explanation speech for existing cards, soonest due first, `--budget-usd` |
| `english_fill.py` | upkeep | find and fill missing `english` |
| `speed_fix.py` | upkeep | bring existing teaching-material clips to one speaking speed |
| `test_replace_rules.py` | tests | checks for the sentence filters |

`podcast-pipeline/`: `episodes.py` (feed and progress), `source_episode.py` (SOURCE),
`finish_episode.py` (MEDIA, WRITE, bookkeeping), `generate_media_podcast.py` (called by it).

Shared modules: `_config.py`, `_env.py`, `_tango.py` (snapshot reads, the `Batch` writer),
`_sources.py` (the sentence cascade and its i+1 ranking), `_style.py` (the explanation and English
gates), `_media.py`, `_speed.py`.

## Reference files

[pipeline.md](references/pipeline.md) · [tango.md](references/tango.md) ·
[setup.md](references/setup.md) · [known-words.md](references/known-words.md) (how "known" is
computed) · [note-type.md](references/note-type.md) (card fields and tags) ·
[explanation-prompt.md](references/explanation-prompt.md) · [english.md](references/english.md) ·
[transcript-schema.md](references/transcript-schema.md), and one file per mode above.
