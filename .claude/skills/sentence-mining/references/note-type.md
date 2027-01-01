# Card fields

Tango has one fixed note shape. `_tango.FIELDS` lists what a batch may write.

| Field | What this skill puts in it |
|---|---|
| `word_form` | Dictionary form of the target word, e.g. `気迫` |
| `reading` | Hiragana reading, e.g. `きはく` (an all-katakana loanword repeats the word) |
| `sentence` | The sentence containing the word; video cards get a `<b>A:</b>` speaker prefix when diarized |
| `sentence_audio_key` | The clip: cut from the source (video, podcast) or the cascade's native audio |
| `picture_key` | The middle frame (video), the cascade's screenshot, or the podcast cover; may be empty |
| `picture_text` | Plain text shown where a missing picture would go (optional) |
| `explanation` | Short Japanese explanation, leading with the word |
| `english` | **Required.** English version of the explanation with the sentence translated, hidden until tapped. Shape: [english.md](english.md) |
| `explanation_audio_key` | Gemini speech of the explanation |
| `source_url` | Where the sentence came from |
| `frequency` | Frequency label, plain text (optional) |
| `previous_versions` | Newest-first archive of sentences replace mode swapped out. A write replaces the whole field, so prepend |
| `ai_instructions` | The learner's note to the next AI pass. The skill obeys it, then clears it ([pipeline.md §CURATE](pipeline.md#2--curate)). A card with a note is held out of review until it is cleared |
| `tags` | See below. A write replaces the whole list (`Batch.set_tags` merges for you) |

Tango looks up pitch accent itself when a note is created or its word or reading changes.

## Tags

- `claude-sentence-mining` (video, podcast) or `claude-sentence-bank` (made from a word list, topic mode)
- `i1` / `i2` / `i3` …: the sentence's level
- `tts::<model>` when it has explanation speech
- `speed::learner` when its clip was evened out, `podcast::<show>::…` in podcast mode

Nothing new is suspended. Cards above i+1 go to the deferred deck.
