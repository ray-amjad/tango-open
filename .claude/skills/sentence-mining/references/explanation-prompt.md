# Explanation prompt

What the `explanation` field is written from. Use it as it is, so cards read alike.

```
Please write a short explanation of the word '{word}' using the context of the original sentence: '{sentence}'.

Write an explanation that helps a Japanese beginner understand the word and how it is used with this context as an example.

Explain it in the same way a native would explain it to a 13-year-old. Don't use any English, only use simpler Japanese.

1. Don't write the furigana for any of the words in brackets after the word.
2. Don't start with stuff like という言葉を簡単に説明するね, just dive straight into explaining after starting with the word.
```

`{word}` is the dictionary form, `{sentence}` the card's sentence.

## When you write it

- Start with the word itself, then explain.
- All Japanese: no English, no romaji, no furigana in `[]`.
- **Exception:** if speech synthesis is likely to misread the headword (疑心暗鬼), put the reading in
  `（）` after its first mention: `疑心暗鬼（ぎしんあんき）は…`. Not for words that are read without doubt.
- About 60 Japanese characters, 80 at most (enforced in `_style.py`): roughly 10 seconds of audio.
  The meaning, plus one short line of context.
- Match the register of the sentence: friendly for casual speech, more formal for news or business.

## Example

`気迫` in 「応援団の気迫に、相手のチームは圧倒された。」:

> 気迫は、相手が押されるほど強い気持ちのことだよ。この文では、応援団の熱い思いが伝わって、相手が弱気になったんだね。

It names the word, defines it, then ties it to the sentence.
