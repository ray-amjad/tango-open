#!/usr/bin/env python3
"""Tokenize, diff against the known-word set, dedupe against the Tango snapshot, rank by JPDB priority.

Input: AssemblyAI transcript JSON (from transcribe.py, after the agent has split it into `sentences`).
Output: candidate cards JSON per source.

Single-call mode lets multiple videos share one SudachiPy load and one known-word scan.

Single-file (stdout):
    analyze.py --transcript T.json --source-id ID --source-url URL > cands.json

Manifest (multi-video, batched):
    analyze.py --manifest manifest.json --output-dir DIR
    # manifest.json is [{"transcript": "path", "source_id": "id", "source_url": "url"}, ...]
    # writes DIR/<source-id>.candidates.json per entry
"""
import argparse
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import load_config, deck_main, deck_deferred, work_dir
from _tango import SnapshotMissing, load_snapshot, mining_decks, select as tango_select

CAP = 50
MAX_SENTENCE_CHARS = 60   # a longer clip is a wall of text

# Prefixes of the full SudachiPy POS tag. na-adjectives (頑固, 静か) are 形状詞,一般 and
# 堂々 is 形状詞,タリ; 形状詞,助動詞語幹 (よう, みたい, そう) is grammar and stays out.
CONTENT_POS_PREFIXES = ("名詞", "動詞", "形容詞", "形状詞,一般", "形状詞,タリ", "副詞", "連体詞", "感動詞")
SKIP_POS_PREFIXES = ("助詞", "助動詞", "補助記号", "記号", "空白", "接尾辞", "接頭辞", "代名詞", "フィラー")

PURE_DIGITS = re.compile(r"^[0-9０-９]+$")
PURE_ASCII = re.compile(r"^[A-Za-z]+$")
PUNCT_ONLY = re.compile(r"^[!?！？。、,\.…\-—~〜]+$")
SINGLE_KANA = re.compile(r"^[぀-ゟ゠-ヿー]$")
KANA_ONLY_SHORT = re.compile(r"^[぀-ゟ゠-ヿー]{1,2}$")
HAS_KANJI = re.compile(r"[一-鿿]")
HAS_KANA = re.compile(r"[぀-ゟ゠-ヿ]")
KANJI_RE = re.compile(r"[一-鿿々]+")

HTML_TAG_RE = re.compile(r"<[^>]+>")
FURIGANA_RE = re.compile(r"([一-龯々]+)\[([ぁ-ゖァ-ヺー]+)\]")

# A leading Netflix-style speaker or sound label: （幾島）本日は… / ［幾島］本日は…
# Capped at 20 inner chars and allows no nested bracket, so a genuine parenthetical
# aside can't be mistaken for a label.
SPEAKER_LABEL_RE = re.compile(r"^[（(［\[][^）)］\]（(［\[]{0,20}[）)］\]]")

# Runtime config — populated by main() from config.json so the rest of the
# module reads plain module globals (no threading config through every call).
MAIN_DECK = ""
DEFERRED_DECK = ""
KNOWN_INTERVAL_THRESHOLD = 21


def strip_html(s):
    s = HTML_TAG_RE.sub("", s.replace("<br>", "\n").replace("<br/>", "\n"))
    return s.replace("　", " ").replace("\xa0", " ").strip()


def strip_furigana(s):
    # Imported furigana lives as `漢字[かんじ]`; drop the reading so the tokenizer sees clean text.
    return FURIGANA_RE.sub(r"\1", s)


def strip_speaker_labels(s):
    """Drop leading subtitle speaker/sound labels — `（幾島）本日は…` → `本日は…`.

    Japanese subtitles often prefix lines with the speaker in full-width parens. Left in,
    the label tokenizes as a real word and lands in the diff as a bogus extra unknown.

    Feed this to the TOKENIZER only, never to the sentence written onto the card — the
    label is part of the source line and the card should keep it verbatim.
    """
    out = (s or "").lstrip()
    while True:
        m = SPEAKER_LABEL_RE.match(out)
        if not m:
            return out
        rest = out[m.end():].lstrip()
        if not rest:
            return out  # the whole line was bracketed — not a label, leave it alone
        out = rest


_sudachi_tokenizer = None
_sudachi_split = None


def _sudachi():
    """Lazily build a single SudachiPy tokenizer (SplitMode C) shared across calls."""
    global _sudachi_tokenizer, _sudachi_split
    if _sudachi_tokenizer is None:
        from sudachipy import dictionary, tokenizer
        _sudachi_tokenizer = dictionary.Dictionary(dict="core").create()
        _sudachi_split = tokenizer.Tokenizer.SplitMode.C  # longest units — best for vocab
    return _sudachi_tokenizer, _sudachi_split


def tokenize(text):
    """Tokenize with SudachiPy (SplitMode C — keeps meaningful compounds whole, e.g.
    警察官/被写体 as single words rather than 警察+官).

    Returns (surface, lemma, normalized, reading, pos) per token:
      lemma      = dictionary_form()   (走った→走る; keeps surface orthography, kana stays kana)
      normalized = normalized_form()   (collapses spelling variants: こもる/籠る→籠もる)
      reading    = reading_form()      (katakana)
      pos        = ",".join(part_of_speech())  — the FULL tag, e.g. 名詞,固有名詞,人名,一般,*,*

    `pos` carries the whole tag so callers can see the sub-categories, specifically
    固有名詞, which is how the diff tells a proper noun from vocabulary. Consumers test it
    with `startswith`; candidate JSON gets only the top-level category.

    The normalized form drives variant-aware known-word matching. Using one in-process tokenizer for both the
    known-set and the mined sentences keeps lemmas aligned (no cross-tokenizer
    false unknowns).
    """
    tok, mode = _sudachi()
    out = []
    for m in tok.tokenize(text, mode):
        out.append((
            m.surface(),
            m.dictionary_form(),
            m.normalized_form(),
            m.reading_form(),
            ",".join(m.part_of_speech()),
        ))
    return out


_LEMMA_READING_CACHE = {}


def lemma_reading(lemma, surface_reading=""):
    """Katakana reading of the DICTIONARY FORM, not of the surface.

    SudachiPy's `reading_form()` reads the token as it appears in the text, but every
    card in this skill is keyed on `dictionary_form()`. Those two disagree the moment a
    word is conjugated, and the card then shows a reading that does not match its own
    headword: こぼす got こぼし (from こぼしたり), たどる got たどっ (from たどってきた),
    注ぐ got そそい (from 注いでいた).

    Re-tokenizing the lemma on its own gives the reading the headword actually has. The
    surface reading is kept only as a fallback for the case where the lemma fails to
    tokenize to a single token, so this can never return an empty reading where the old
    code returned something."""
    if not lemma:
        return surface_reading
    if lemma in _LEMMA_READING_CACHE:
        return _LEMMA_READING_CACHE[lemma]
    tok, mode = _sudachi()
    try:
        morphemes = tok.tokenize(lemma, mode)
        reading = "".join(m.reading_form() for m in morphemes)
    except Exception:
        reading = ""
    result = reading or surface_reading
    _LEMMA_READING_CACHE[lemma] = result
    return result


def is_content_word(pos):
    if any(pos.startswith(p) for p in SKIP_POS_PREFIXES):
        return False
    return any(pos.startswith(p) for p in CONTENT_POS_PREFIXES)


def is_proper_noun(pos):
    """Names of people, places and works — context in a sentence, never vocabulary.

    Deliberately NOT folded into `is_content_word()`: that function also drives video
    mode's card *generation*, and dropping proper nouns there would quietly change what
    video mode proposes. This is applied only at the two extra-unknown COUNTING sites
    (audiobook_scan / _sources), where a name inflates the reported i-level and can
    push an otherwise-clean sentence out of i+1.
    """
    return "固有名詞" in pos


def is_card_worthy(lemma):
    if not lemma:
        return False
    if PURE_DIGITS.match(lemma) or PURE_ASCII.match(lemma) or PUNCT_ONLY.match(lemma):
        return False
    if SINGLE_KANA.match(lemma):
        return False
    # No Japanese script at all → an emoji or stray symbol, not a word. Sudachi tags an
    # unknown symbol as 名詞,普通名詞,サ変可能 (☺︎ for one), so POS
    # can't catch it and this check has to. Safe globally: nothing scriptless is a card.
    if not HAS_KANJI.search(lemma) and not HAS_KANA.search(lemma):
        return False
    if not HAS_KANJI.search(lemma) and KANA_ONLY_SHORT.match(lemma):
        return False
    return True


def kata_to_hira(s):
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s)


def extract_kanji_stem(lemma):
    m = KANJI_RE.match(lemma)
    return m.group(0) if m else ""


def load_known_intervals(sources):
    """Every lemma the learner has met, with the longest card interval it has reached.

    For each configured source (a Tango deck, or every deck when null, + a note
    field), read the field off every note in the local Tango snapshot, tokenize it
    (SudachiPy), and record every content lemma's HIGHEST card interval. Using the same tokenizer here and on
    the mined sentences guarantees lemmas line up (no cross-tokenizer false
    unknowns).

    Returns (intervals, norm_intervals):
      intervals       {dictionary_form: highest_interval_in_days}
      norm_intervals  {normalized_form: highest_interval_in_days}
    The second map powers variant-aware known matching (こもる counts as known if
    籠る is known, since both normalize to 籠もる).
    New/learning cards have interval 0, so they fall below the known threshold.
    """
    intervals = {}
    norm_intervals = {}
    for src in sources or []:
        field = (src.get("field") or "").strip()
        if not field:
            continue
        rows = tango_select(deck=src.get("deck") or None)
        if not rows:
            print(f"  known-source matched 0 notes: deck={src.get('deck')!r}", file=sys.stderr)
            continue
        if field not in rows[0]:
            print(f"  WARNING: field {field!r} is not in the snapshot (check config.known_words)", file=sys.stderr)
            continue
        for n in rows:
            ivl = n["card"].get("interval_days", 0) or 0
            text = strip_html(strip_furigana(n.get(field) or ""))
            if not text:
                continue
            for surface, lemma, normalized, reading, pos in tokenize(text):
                if not is_content_word(pos) or not is_card_worthy(lemma):
                    continue
                if ivl > intervals.get(lemma, -(10**9)):
                    intervals[lemma] = ivl
                if normalized and ivl > norm_intervals.get(normalized, -(10**9)):
                    norm_intervals[normalized] = ivl
    return intervals, norm_intervals


def read_extra_words(path):
    """known_words.extra_words_file: one word per line, for a learner whose collection does not
    show yet what they already know. A missing file stops the run rather than silently
    turning every one of those words back into an unknown."""
    if not path:
        return []
    if not os.path.exists(path):
        sys.exit(f"known_words.extra_words_file: {path} does not exist")
    with open(path, encoding="utf-8") as f:
        return [w for w in (line.split("\t")[0].strip() for line in f) if w and not w.startswith("#")]


def add_extra_words(words, intervals, norm_intervals):
    """Count each listed word as just mature. Only a word that is one token counts: a phrase
    would mark its parts known."""
    for w in words:
        toks = tokenize(w)
        if len(toks) != 1:
            continue
        _s, lemma, normalized, _r, _p = toks[0]
        intervals[lemma] = max(intervals.get(lemma, 0), KNOWN_INTERVAL_THRESHOLD)
        norm_intervals[normalized] = max(norm_intervals.get(normalized, 0), KNOWN_INTERVAL_THRESHOLD)


def _sources_key(sources):
    import hashlib
    blob = json.dumps(sources, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(blob.encode("utf-8")).hexdigest()


def get_known_intervals(cfg, force_refresh=False):
    """load_known_intervals with an optional on-disk cache.

    Tokenizing a large collection takes a while, so re-running it for every
    single-video mine is wasteful. Cache the lemma->interval map under work_dir,
    keyed on the exact sources list (so editing config auto-invalidates), the
    threshold and the snapshot's exported_at (so a fresh pull invalidates it).
    TTL is config.known_words.cache_hours (default 6; 0 disables).
    Pass --refresh-known to force a rescan.

    Returns (intervals, norm_intervals) — see load_known_intervals.
    """
    global KNOWN_INTERVAL_THRESHOLD  # load_mature_kanji_stems and the callers read it after this
    kw = cfg["known_words"]
    KNOWN_INTERVAL_THRESHOLD = kw.get("interval_threshold", 21)
    sources = kw.get("sources", [])
    cache_hours = kw.get("cache_hours", 6)
    extra_file = kw.get("extra_words_file") or ""
    extra = read_extra_words(extra_file)
    cache_path = work_dir(cfg) / ".known_cache.json"
    key = _sources_key([sources, extra]) + ":" + load_snapshot()["exported_at"]

    if not force_refresh and cache_hours and os.path.exists(cache_path):
        try:
            with open(cache_path, encoding="utf-8") as f:
                cached = json.load(f)
            age_h = (time.time() - cached.get("ts", 0)) / 3600
            if (cached.get("sources_key") == key
                    and cached.get("threshold") == KNOWN_INTERVAL_THRESHOLD
                    and age_h < cache_hours):
                print(f"  known-set: cache hit ({age_h:.1f}h old, "
                      f"{len(cached['intervals'])} lemmas)", file=sys.stderr)
                return cached["intervals"], cached["norm_intervals"]
        except Exception:  # noqa: BLE001 — corrupt cache → just rescan
            pass

    intervals, norm_intervals = load_known_intervals(sources)
    add_extra_words(extra, intervals, norm_intervals)
    if cache_hours:
        try:
            cache_path.parent.mkdir(parents=True, exist_ok=True)
            with open(cache_path, "w", encoding="utf-8") as f:
                json.dump({
                    "sources_key": key,
                    "threshold": KNOWN_INTERVAL_THRESHOLD,
                    "ts": time.time(),
                    "intervals": intervals,
                    "norm_intervals": norm_intervals,
                }, f, ensure_ascii=False)
        except Exception:  # noqa: BLE001
            pass
    return intervals, norm_intervals


def load_mature_kanji_stems(intervals):
    stems = set()
    for lemma, interval in intervals.items():
        if interval >= KNOWN_INTERVAL_THRESHOLD:
            stem = extract_kanji_stem(lemma)
            if stem:
                stems.add(stem)
    return stems


def load_jpdb_priority(path):
    """Optional frequency ranking. Missing/empty path → empty map (ranking then
    falls back to source order, which is fine)."""
    priority = {}
    if not path or not os.path.exists(path):
        if path:
            print(f"  JPDB priority CSV not found at {path} — ranking by source order.",
                  file=sys.stderr)
        return priority
    with open(path, encoding="utf-8") as f:
        for i, line in enumerate(f):
            if i == 0:
                continue
            lemma = line.strip()
            if lemma and lemma not in priority:
                priority[lemma] = i
    return priority


def existing_wordforms_in_deck():
    """Wordform -> {note_id, needs_media} for every card already in the mining decks.

    `needs_media` flags a card with no sentence audio at all: a bare import or a manual
    add that was never built up. A word that dedupes against
    one of these isn't just skipped: analyze_one() surfaces it as a flesh-out candidate
    so CURATE can offer to fix the existing card instead of silently dropping the word.
    """
    decks = mining_decks()
    if not decks:  # no decks configured — skip dedupe rather than match all
        return {}
    forms = {}
    for n in tango_select(decks=decks):
        wf = (n.get("word_form") or "").strip()
        if wf:
            forms[wf] = {"note_id": n["id"], "needs_media": not n.get("sentence_audio_key")}
    return forms


def _dominant_speaker(sent):
    """Best-effort speaker label for a sentence. Prefers an explicit `speaker`
    field set when the transcript was split; otherwise picks the most-frequent speaker across
    the sentence's words."""
    if sent.get("speaker"):
        return sent["speaker"]
    counts = {}
    for w in sent.get("words", []):
        sp = w.get("speaker")
        if sp:
            counts[sp] = counts.get(sp, 0) + 1
    if not counts:
        return None
    return max(counts.items(), key=lambda kv: kv[1])[0]


def analyze_one(transcript, source_id, source_url, intervals, norm_intervals, mature_stems, priority, existing):
    annotated_sentences = []
    for idx, sent in enumerate(transcript["sentences"]):
        if len(sent["text"]) > MAX_SENTENCE_CHARS:
            continue
        tokens = tokenize(sent["text"])
        content = [(s, l, n, r, p) for (s, l, n, r, p) in tokens if is_content_word(p)]
        unknown = []
        for surface, lemma, normalized, reading, pos in content:
            if not is_card_worthy(lemma):
                continue
            if intervals.get(lemma, 0) >= KNOWN_INTERVAL_THRESHOLD:
                continue
            # Variant-aware: known if any spelling variant (same normalized form)
            # is known — e.g. candidate こもる is skipped when 籠る is known.
            if normalized and norm_intervals.get(normalized, 0) >= KNOWN_INTERVAL_THRESHOLD:
                continue
            stem = extract_kanji_stem(lemma)
            if stem and stem in mature_stems:
                continue
            unknown.append({
                "surface": surface,
                "lemma": lemma,
                # The lemma's reading, NOT the surface's — see lemma_reading().
                "reading_kata": lemma_reading(lemma, reading),
                "reading_hira": kata_to_hira(lemma_reading(lemma, reading)),
                # Bare top-level category — tokenize() returns the full tag now, but
                # references/transcript-schema.md documents `pos` as 名詞/動詞/….
                "pos": pos.split(",")[0],
            })
        annotated_sentences.append({
            "idx": idx,
            "text": sent["text"],
            "start_ms": sent["start_ms"],
            "end_ms": sent["end_ms"],
            "speaker": _dominant_speaker(sent),
            "words": sent["words"],
            "unknown_lemmas": unknown,
        })

    best_sentence_for_lemma = {}
    for sent in annotated_sentences:
        for u in sent["unknown_lemmas"]:
            lemma = u["lemma"]
            current = best_sentence_for_lemma.get(lemma)
            score = (len(sent["unknown_lemmas"]), sent["idx"])
            if current is None or score < current["score"]:
                best_sentence_for_lemma[lemma] = {
                    "score": score,
                    "sentence": sent,
                    "unknown_info": u,
                }

    candidates = []
    flesh_out = []
    already_carded = []
    skipped_dupes = 0
    for lemma, picked in best_sentence_for_lemma.items():
        if lemma in existing:
            skipped_dupes += 1
            hit = existing[lemma]
            s = picked["sentence"]
            already_carded.append({
                "lemma": lemma,
                "note_id": hit["note_id"],
                "sentence": s["text"],
                "sentence_idx": s["idx"],
                "sentence_start_ms": s["start_ms"],
                "sentence_end_ms": s["end_ms"],
                "unknown_count_in_sentence": len(s["unknown_lemmas"]),
            })
            if hit.get("needs_media"):
                flesh_out.append({
                    "lemma": lemma,
                    "note_id": hit["note_id"],
                    "seen_in_sentence": picked["sentence"]["text"],
                })
            continue
        sent = picked["sentence"]
        info = picked["unknown_info"]
        unknown_count = len(sent["unknown_lemmas"])
        deck = MAIN_DECK if unknown_count == 1 else DEFERRED_DECK
        i_level = f"i{min(unknown_count, 9)}"

        target_start_ms = sent["start_ms"]
        for w in sent["words"]:
            if info["surface"] in w["text"] or w["text"] in info["surface"]:
                target_start_ms = w["start_ms"]
                break

        candidates.append({
            "lemma": lemma,
            "reading": info["reading_hira"],
            "surface": info["surface"],
            "pos": info["pos"],
            "sentence": sent["text"],
            "sentence_idx": sent["idx"],
            "sentence_start_ms": sent["start_ms"],
            "sentence_end_ms": sent["end_ms"],
            "speaker": sent["speaker"],
            "target_word_start_ms": target_start_ms,
            "unknown_count_in_sentence": unknown_count,
            "deck": deck,
            "i_level": i_level,
            "jpdb_rank": priority.get(lemma, 10**9),
        })

    candidates.sort(key=lambda c: (c["jpdb_rank"], c["sentence_idx"]))
    capped = candidates[:CAP]
    return {
        "source_id": source_id,
        "source_url": source_url,
        "stats": {
            "total_sentences": len(annotated_sentences),
            "unknown_lemmas_found": len(best_sentence_for_lemma),
            "skipped_duplicates": skipped_dupes,
            "candidates_after_cap": len(capped),
            "flesh_out_candidates": len(flesh_out),
            "already_carded": len(already_carded),
        },
        "candidates": capped,
        # Words that deduped against an existing card with NO sentence_audio at all —
        # see pipeline.md §2c. Not new cards; feed the note_ids to
        # `replace_search.py --note-ids` to get each one a real sentence + media.
        "flesh_out": flesh_out,
        # Every not-yet-known word that deduped against an existing card, with the best
        # sentence this video has for it. The input to a recency replace (video-mode.md §1e):
        # re-learning a word from a clip just watched beats an old sentence.
        "already_carded": already_carded,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--transcript")
    ap.add_argument("--source-id")
    ap.add_argument("--source-url", default="")
    ap.add_argument("--manifest", help="JSON array of {transcript, source_id, source_url}.")
    ap.add_argument("--output-dir", help="Directory to write per-source candidate JSON when --manifest is used.")
    ap.add_argument("--refresh-known", action="store_true",
                    help="Force a rescan of the known-word set, ignoring the cache.")
    args = ap.parse_args()

    if not args.manifest and not args.transcript:
        ap.error("either --transcript or --manifest is required")

    # Pull per-user setup and publish it to the module globals the helpers read.
    global MAIN_DECK, DEFERRED_DECK, KNOWN_INTERVAL_THRESHOLD
    cfg = load_config()
    MAIN_DECK = deck_main(cfg)
    DEFERRED_DECK = deck_deferred(cfg)
    KNOWN_INTERVAL_THRESHOLD = cfg["known_words"].get("interval_threshold", 21)
    try:
        load_snapshot()
    except SnapshotMissing as e:
        sys.exit(str(e))

    # Load shared state once.
    intervals, norm_intervals = get_known_intervals(cfg, force_refresh=args.refresh_known)
    print(f"  known lemmas (interval >= {KNOWN_INTERVAL_THRESHOLD}): "
          f"{sum(1 for v in intervals.values() if v >= KNOWN_INTERVAL_THRESHOLD)} "
          f"of {len(intervals)} seen", file=sys.stderr)
    mature_stems = load_mature_kanji_stems(intervals)
    priority = load_jpdb_priority(cfg.get("jpdb_priority_csv"))
    existing = existing_wordforms_in_deck()

    if args.manifest:
        if not args.output_dir:
            ap.error("--output-dir is required with --manifest")
        os.makedirs(args.output_dir, exist_ok=True)
        with open(args.manifest, encoding="utf-8") as f:
            entries = json.load(f)
        summary = []
        for e in entries:
            with open(e["transcript"], encoding="utf-8") as tf:
                transcript = json.load(tf)
            out = analyze_one(
                transcript, e["source_id"], e.get("source_url", ""),
                intervals, norm_intervals, mature_stems, priority, existing,
            )
            out_path = os.path.join(args.output_dir, f"{e['source_id']}.candidates.json")
            with open(out_path, "w", encoding="utf-8") as of:
                json.dump(out, of, ensure_ascii=False, indent=2)
            summary.append({
                "source_id": e["source_id"],
                "output": out_path,
                "candidates": out["stats"]["candidates_after_cap"],
                "duplicates_skipped": out["stats"]["skipped_duplicates"],
                "flesh_out_candidates": out["stats"]["flesh_out_candidates"],
            })
        print(json.dumps({"results": summary}, ensure_ascii=False, indent=2))
    else:
        with open(args.transcript, encoding="utf-8") as f:
            transcript = json.load(f)
        out = analyze_one(
            transcript, args.source_id, args.source_url,
            intervals, norm_intervals, mature_stems, priority, existing,
        )
        print(json.dumps(out, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
