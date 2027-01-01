"""House-style checks, shared by every path that writes an explanation.

The rules here are ENFORCED, not advised: push.py, the generate_media scripts, and every
*_apply.py call refuse_if_bad_explanations() before doing any work, so a card whose
explanation is empty or doesn't open by naming the word cannot reach Tango. The TTS must
say the headword: that's the point of the explanation audio.

leads_with_word() is also what the scans use to find such cards; the gate helpers below
wrap it for the write paths.
"""
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from analyze import strip_furigana, strip_html  # noqa: E402  (SudachiPy loads lazily)

KANJI = re.compile(r"[一-鿿]")

# Aim for about 60, refuse anything over 80. A guideline alone lets them drift to twice
# that, and every extra character is read aloud.
EXPLANATION_TARGET_CHARS = 60
EXPLANATION_MAX_CHARS = 80


_DUP_COUNTER = re.compile(r"\s*[（(]\d+[)）]\s*$")


def norm_word(w: str) -> str:
    # Some word fields carry an Anki duplicate counter — `わけには行かない (2)` — which is
    # not part of the word and breaks exact matching against a correct opener.
    return _DUP_COUNTER.sub("", strip_furigana(strip_html(w)).strip())


def leads_with_word(explanation: str, word: str) -> bool:
    """House style: the explanation opens by NAMING the word, so the TTS actually says the
    headword. We look in the opening clause (before
    the first 、or 。), which is where the canonical `X は、…` opener always puts it.

    An exact substring match is too strict, because a card's word is often an INFLECTED form
    (突っ伏した, 猟奇的な) while the correct explanation opens with the dictionary form
    (突っ伏す, 猟奇的). Those are naming the headword, not dodging it. So we fall back to the
    word's kanji skeleton — 突っ伏した → 突伏 — and accept the opener if those kanji all show
    up, in order, in the head. That tolerates okurigana drift without matching an unrelated
    word that merely shares one kanji.

    Both fallbacks are ANCHORED near the start of the opener (unlike the exact match):
    they're lossy, and unanchored they accept the word's kanji merely OCCURRING
    mid-clause: pipeline.md's own ❌ example (`やろうと…途中で残して…` for やり残す) would
    pass through the 残 of 残して, 14 chars in. A correct opener
    names the word at the start (at most behind a 「 or a quote), so the anchor is
    "where this char sits inside the word itself, plus 2" — which keeps ひっくり返す
    (first kanji 4 chars in) passing while rejecting the mid-clause accident."""
    exp = strip_html(explanation).strip()
    w = norm_word(word)
    if not exp or not w:
        return False
    head = re.split(r"[、。\n]", exp, maxsplit=1)[0]
    if w in head:
        return True
    SLACK = 2  # room for an opening 「 or quote before the word
    kanji = KANJI.findall(w)
    if not kanji:
        # Kana-only word with no exact hit. An inflected kana word (なびかせて,
        # ほのめかしとくから) never exact-matches an opener that correctly names the
        # dictionary form (なびかせる, ほのめかす), and there's no kanji skeleton to
        # fall back on — so accept a shared kana stem instead: the word's first 4 kana
        # (or all of it, if shorter) opening the clause is the headword being named,
        # not an accident. Without this the check can NEVER pass such a card, so it
        # re-flags — and re-TTSes — a correct explanation on every run.
        need = min(len(w), 4)
        pos = head.find(w[:need])
        return 0 <= pos <= SLACK
    pos = head.find(kanji[0])
    if pos < 0 or pos > w.find(kanji[0]) + SLACK:
        return False
    for k in kanji[1:]:
        pos = head.find(k, pos + 1)
        if pos < 0:
            return False
    return True


def dup_counter_leak(word: str, text: str) -> bool:
    """True when `text` carries the word's Anki duplicate counter (`生命 (2)`). The counter
    is not part of the word: in an explanation the TTS reads it out, and in the English it
    shows as `<b>生命 (2)</b> means`."""
    m = _DUP_COUNTER.search(strip_html(word or "").strip())
    if not m:
        return False
    n = re.sub(r"\D", "", m.group(0))
    return re.search(rf"[（(]\s*{n}\s*[)）]", strip_html(text or "")) is not None


def explanation_offenders(pairs, allow_empty=False, allow_long=False):
    """[(word, explanation)] → [(word, reason)] for entries that must not be written.

    allow_empty=True skips the empty check, for callers with their own semantics for an
    empty explanation (audiobook_apply --allow-missing-explanations does field-only fixes;
    instructions_apply retts warns per-entry). A NON-empty explanation that fails
    leads_with_word is never waivable — there is no legitimate use for one.

    allow_long=True skips the length limit, only for re-speaking text already on a card
    (instructions_apply), which is not writing a new explanation."""
    out = []
    for word, exp in pairs:
        exp = (exp or "").strip()
        if not exp:
            if not allow_empty:
                out.append((word, "explanation is empty"))
        elif not leads_with_word(exp, word):
            out.append((word, "explanation does not open by naming the word"))
        elif dup_counter_leak(word, exp):
            out.append((word, f"explanation carries the duplicate counter; name the word as {norm_word(word)}"))
        elif not allow_long and len(strip_html(exp)) > EXPLANATION_MAX_CHARS:
            out.append((word, f"explanation is {len(strip_html(exp))} chars, limit {EXPLANATION_MAX_CHARS}"))
    return out


def refuse_if_bad_explanations(pairs, context, allow_empty=False, allow_long=False):
    """Hard gate: exit(1) listing every offender. Call BEFORE any TTS/media/write work,
    so nothing is spent or half-written when the draft needs fixing."""
    offenders = explanation_offenders(pairs, allow_empty=allow_empty, allow_long=allow_long)
    if not offenders:
        return
    print(f"\n⛔ {context}: {len(offenders)} explanation(s) violate house style — "
          "nothing was written.", file=sys.stderr)
    for word, reason in offenders:
        print(f"   · {word}: {reason}", file=sys.stderr)
    print("Every explanation must open by NAMING the word (「やり残すは、…」 — dictionary "
          "form of an inflected word is fine) so the TTS says the headword, and stay within "
          f"{EXPLANATION_MAX_CHARS} characters (aim for {EXPLANATION_TARGET_CHARS}).\n"
          "Fix these entries in the draft (or delete them from it), then re-run.",
          file=sys.stderr)
    sys.exit(1)


# ── English ────────────────────────────────────────────────────────────────────
# Every card carries an `english` field: the English version of the explanation plus a
# translation of the sentence, hidden on the card until tapped. Every path that writes an
# explanation must write English beside it.
#
# House shape:
#   <p><b>WORD</b> means …. In this sentence, 「SENTENCE」 ("ENGLISH TRANSLATION"), ….</p>
_JP = re.compile(r"[぀-ヿ一-鿿]")


def english_offenders(triples):
    """[(word, explanation, english)] → [(word, reason)]. Only checked where an
    explanation is being written: no explanation, no English needed."""
    out = []
    for word, exp, eng in triples:
        if not (exp or "").strip():
            continue
        text = strip_html(eng or "").strip()
        if not text:
            out.append((word, "english is empty"))
            continue
        latin = sum(c.isascii() and c.isalpha() for c in text)
        if latin < 2 * len(_JP.findall(text)):
            out.append((word, "english is mostly Japanese"))
        elif dup_counter_leak(word, eng):
            out.append((word, f"english carries the duplicate counter; write <b>{norm_word(word)}</b>"))
        elif "<b>" not in (eng or ""):
            out.append((word, "english does not bold the word (<b>WORD</b>)"))
        elif '("' not in text and "(“" not in text:
            out.append((word, 'english has no ("…") translation of the sentence'))
    return out


def refuse_if_missing_english(triples, context):
    """Hard gate, like refuse_if_bad_explanations: exit(1) before any spend or write."""
    offenders = english_offenders(triples)
    if not offenders:
        return
    print(f"\n⛔ {context}: {len(offenders)} entr(ies) have no usable `english` — "
          "nothing was written.", file=sys.stderr)
    for word, reason in offenders:
        print(f"   · {word}: {reason}", file=sys.stderr)
    print('Write `english` beside every explanation: <p><b>WORD</b> means …. In this sentence, '
          '「SENTENCE」 ("translation"), ….</p>  See references/english.md.', file=sys.stderr)
    sys.exit(1)
