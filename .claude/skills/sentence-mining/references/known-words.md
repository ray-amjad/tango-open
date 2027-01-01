# Known words: the i+1 diff

The point of i+1 mining is to make cards only for words the learner does **not** know, in sentences
where that word is the only new thing. The skill works out the "known" set itself, from the cards.

## How "known" is computed

```jsonc
"known_words": {
  "interval_threshold": 21,   // known once a word's longest card interval reaches this many days
  "cache_hours": 6,           // reuse the scanned set for N hours (0 = always rescan)
  "sources": [{ "deck": null, "field": "sentence" }],   // null = every deck
  "extra_words_file": ""      // optional: words known without a mature card
}
```

For every source, over the local snapshot (`analyze.py` → `load_known_intervals`):

1. Take every note in `deck` (or all of them) with its `field` and the card's `interval_days`.
2. Strip HTML and `漢字[かんじ]` furigana, then tokenize with **SudachiPy** (SplitMode C).
3. Record, for each content word, the **longest** interval of any card it appears in.

A word is **known** at or above `interval_threshold`. New and learning cards have interval 0, so
their words still count as unknown and can be mined. A word is also known when:

- a spelling **variant** is: Sudachi's normalized form collapses them, so knowing 籠る covers こもる;
- its leading **kanji stem** is on a mature word, which catches inflected and compound forms. This
  is used only for words *inside* a sentence, never to decide that a target word is known
  ([pipeline.md §ROUTE](pipeline.md#6--route)).

**Why one tokenizer for both sides:** the mined sentences and the known set go through the same
`tokenize()`, so a word is spelled the same in both and a known one can't slip through as unknown.
SplitMode C keeps compounds whole (`警察官`, not `警察` + `官`), which makes better cards.

## Choosing sources

`sentence` is the big one: it captures every word met in context. `word_form` works too, and yields
just that word. Leave out a deck whose cards say nothing about what the learner knows.

## A new collection

With no mature cards, everything is unknown: most candidates come out above i+1 and go to the
deferred deck. That is right for a beginner. For a learner who already knows a few thousand words,
put them in a text file, one per line (a JLPT list up to their level, an export from another app),
and set `extra_words_file`. Each single-word line counts as just mature; phrases are ignored. Drop
the file once the collection speaks for itself. Importing an existing collection into Tango is
better still, because its intervals come along.

## Threshold and cache

21 days is the usual line for a "mature" card. Higher mines more; lower mines less.

The scan is cached in `<work_dir>/.known_cache.json`, keyed on the sources, the extra words, the
threshold and the snapshot, so changing any of them rescans. `--refresh-known` forces it.
