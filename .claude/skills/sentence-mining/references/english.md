# The `english` field

Every card carries `english` beside its Japanese `explanation`: the explanation in English, with
the card's sentence quoted and translated. Tango hides it until it is tapped, so it is the fallback
when the Japanese doesn't land.

**It is required.** Every path that writes an explanation refuses an entry without English
(`_style.refuse_if_missing_english()`, beside `refuse_if_bad_explanations()`). Write `english` in the
same pass as `explanation`, into the same entry (instructions mode: `new_english` beside
`new_explanation`).

## Shape

One `<p>`, the word in `<b>`, three moves, mirroring the Japanese explanation:

```html
<p><b>WORD</b> means …(definition, as the explanation gives it)…. …(the explanation's extra
line, if any)…. In this sentence, 「SENTENCE」 ("NATURAL ENGLISH TRANSLATION"), …(what the
explanation says the sentence means)….</p>
```

Example (すってんてん):

```html
<p><b>すってんてん</b> means having used up or lost all your money, with nothing left. In this
sentence, 「宝くじを買いすぎて、すってんてんになった」 ("I bought too many lottery tickets and ended
up flat broke"), the speaker spent every yen they had on lottery tickets.</p>
```

- `<b>WORD</b>` is the card's `word_form`, exactly.
- Translate the explanation faithfully; don't add facts it doesn't have.
- Quote the sentence in 「」 **without** furigana, speaker prefixes (`E:`, `<b>A:</b>`) or HTML,
  then a natural, idiomatic translation in `("…")`. This translation is the part people use most.
- If the explanation quotes Japanese (`「生中継」`), keep it and gloss it: `「生中継」 (live broadcast)`.
- Plain, friendly English, the same register as the explanation. No romaji.

The gate checks: non-empty, mostly English, `<b>` present, and a `("…")` translation.

## Backfill

`scripts/english_fill.py scan` lists every card with an explanation but no English (from a
full snapshot) into `<work_dir>/english/todo.json`; fill `english` per entry; `english_fill.py
apply --draft …` builds one batch that writes only `english`, skipping cards that gained it in
the meantime. A re-scan keeps English already written for unchanged explanations.
