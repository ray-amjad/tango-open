#!/usr/bin/env python3
"""The sentence engine — ONE canonical way to answer "what's the best example
sentence for this word, for THIS learner?"

Canonical source order (references/pipeline.md):

    1. Nadeshiko              api.nadeshiko.co         image + audio, drama-heavy (free API key)
    2. sentencesearch         cached static corpus     audio only, ~45k sentences
    3. kotu.io                live API                 audio only, TV/news/audiobook

These are other people's services: whoever runs this must follow each one's terms.

Each tier is tried only if the previous ones yield nothing usable *for this learner*.
None of these corpora know what the learner knows, so we graft that back on: every
candidate from every tier is tokenized with the same SudachiPy + known-word machinery
`analyze.py` uses, and ranked by how few OTHER content words are unknown — a true i+1
for this collection, not a generic JLPT level.

Both `replace_search.py` (fix an existing card's sentence) and `find_sentences.py` (topic
mode: mine a new card from a word list) call `best_for_word()` here, so a word gets the same
sentence whichever way it arrives.

The ONLY difference between the two callers is what they do with the result:
  replace_search  → update an existing note (and drops a candidate identical to the
                    card's current sentence, since that's not an improvement)
  find_sentences  → add a new note
"""
from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _config import work_dir
import analyze  # tokenizer + known-word diff (importing does NOT run its main())

NADESHIKO_SEARCH = "https://api.nadeshiko.co/v1/search"
SENTENCESEARCH_DATA_URL = "https://sentencesearch.neocities.org/data/all_v11.json"
SENTENCESEARCH_AUDIO_BASE = "https://receptomanijalogi.web.app/audio/"
SENTENCESEARCH_CACHE_DAYS = 30   # re-download the static corpus at most monthly
KOTU_SEARCH = "https://api.kotu.io/v2/media/anki/subtitles"
KOTU_AUDIO_BASE = "https://api.kotu.io/v2/media/audio/external/"  # + externalFile.id

LEN_MIN = 10          # below this, hits are usually fragments
LEN_MAX = 45          # above this, the clip becomes a wall of text
LEN_SWEET = 22        # ideal length; ranking prefers candidates near this
FETCH_LIMIT = 30      # candidates to pull per word before filtering
REQUEST_DELAY = 1.2   # seconds between corpus requests, so a long run stays polite


# Invisible text-direction marks (U+200E/200F, U+202A-202E, U+2066-2069) ride along in some
# subtitle text. Left in, the card's own sentence no longer matches itself and comes back as
# the top replacement pick.
_BIDI = re.compile("[\u200e\u200f\u202a-\u202e\u2066-\u2069]")


def norm(s):
    """Collapse to comparable form: strip html, invisible direction marks, spaces, and
    trailing ellipsis/punct."""
    return re.sub(r"[\s　。、！？…\.\!\?]+", "", _BIDI.sub("", analyze.strip_html(s)))


def jp_len(s):
    return len(analyze.strip_html(s))


# ──────────────────────────────── tier 1: Nadeshiko ──────────────────────────────────

def nadeshiko_search(word, key, limit=FETCH_LIMIT):
    """POST /v1/search, normalized to the shared `ex` shape so the
    scorer and filters work unchanged. Nadeshiko's drama-heavy corpus covers formal /
    abstract words an anime-skewed corpus misses. `take` max is 50 (60 → HTTP 400)."""
    body = json.dumps({
        "query": {"search": word, "exactMatch": True},
        "take": limit,
        "sort": {"mode": "ASC"},                       # shortest first
        "filters": {"category": ["ANIME", "JDRAMA"]},
    }).encode()
    url, last = NADESHIKO_SEARCH, None
    for attempt in range(5):
        try:
            req = urllib.request.Request(
                url, data=body, method="POST",
                headers={"Authorization": f"Bearer {key}",
                         "Content-Type": "application/json",
                         "User-Agent": "sentence-mining/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.loads(r.read())
            break
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 429:
                time.sleep(5 * (attempt + 1)); continue
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            last = e
            time.sleep(3 * (attempt + 1))
    else:
        raise RuntimeError(f"Nadeshiko unreachable after retries: {last}")

    out = []
    for s in data.get("segments", []):
        tj = s.get("textJa") or {}
        urls = s.get("urls") or {}
        toks = tj.get("tokens") or []
        wl = [t.get("s") or "" for t in toks] if isinstance(toks, list) else []
        out.append({
            "sentence": tj.get("content", ""),
            "word_list": wl,
            "translation": (s.get("textEn") or {}).get("content", ""),
            "image": urls.get("imageUrl", ""),
            "sound": urls.get("audioUrl", ""),
            "title": s.get("mediaPublicId", "nadeshiko"),
            "id": s.get("publicId", ""),
            "sentence_with_furigana": "",
        })
    return out


# ─────────────────────────── tier 2: sentencesearch (cached) ─────────────────────────

def load_sentencesearch(cfg):
    """Download (and cache) the sentencesearch.neocities static corpus, return its
    records. The site searches all ~45k sentences client-side from one JSON, so we
    mirror that file into work_dir/cache and substring-search it locally — no per-word
    HTTP, no rate limit. Returns [] if it can't be fetched (the tier is then skipped)."""
    cache = work_dir(cfg) / "cache" / "sentencesearch_all_v11.json"
    fresh = cache.exists() and (
        time.time() - cache.stat().st_mtime) < SENTENCESEARCH_CACHE_DAYS * 86400
    if not fresh:
        try:
            cache.parent.mkdir(parents=True, exist_ok=True)
            req = urllib.request.Request(
                SENTENCESEARCH_DATA_URL, headers={"User-Agent": "sentence-mining/1.0"})
            with urllib.request.urlopen(req, timeout=60) as r:
                cache.write_bytes(r.read())
        except Exception as e:  # noqa: BLE001
            if not cache.exists():
                print(f"  · sentencesearch corpus unavailable: {e}", file=sys.stderr)
                return []
            # stale-but-present cache is better than nothing — fall through and use it
    try:
        return json.loads(cache.read_text())
    except Exception:  # noqa: BLE001
        return []


def sentencesearch_examples(word, data):
    """Substring-match the cached sentencesearch corpus. Audio-only (no image); each
    record is {source, audio_jap, jap, eng} and the clip lives at AUDIO_BASE+audio_jap."""
    out = []
    for rec in data:
        jap = rec.get("jap", "")
        if word and word in jap:
            out.append({
                "sentence": jap,
                "word_list": [],                          # not tokenized → never bare-flagged
                "translation": rec.get("eng", ""),
                "image": "",
                "sound": SENTENCESEARCH_AUDIO_BASE + urllib.parse.quote(rec.get("audio_jap", "")),
                "title": rec.get("source", "sentencesearch"),
                "id": rec.get("audio_jap", ""),
                "sentence_with_furigana": "",
            })
            if len(out) >= FETCH_LIMIT:
                break
    return out


# ──────────────────────────────── tier 3: kotu.io ────────────────────────────────────

def kotu_search(word, limit=FETCH_LIMIT):
    """Query kotu.io's media-example API (TV/anime/news/audiobook, native audio per
    subtitle). Audio-only: the clip is at KOTU_AUDIO_BASE + externalFile.id; there is no
    screenshot. Substring (not exact) match, so `looks_misleading` earns its keep here
    dropping compound hits like 鉱山-inside-住友金属鉱山."""
    qs = urllib.parse.urlencode(
        {"q": word, "limit": str(limit), "order": "descending", "sort": "default"})
    url = f"{KOTU_SEARCH}?{qs}"
    last = None
    for attempt in range(4):
        try:
            req = urllib.request.Request(url, headers={"User-Agent": "sentence-mining/1.0"})
            with urllib.request.urlopen(req, timeout=30) as r:
                items = json.loads(r.read()).get("items", [])
            break
        except urllib.error.HTTPError as e:
            last = e
            if e.code == 429:
                time.sleep(3 * (attempt + 1)); continue
            raise
        except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
            last = e
            time.sleep(2 * (attempt + 1))
    else:
        raise RuntimeError(f"kotu unreachable after retries: {last}")

    out = []
    for it in items:
        fid = (it.get("externalFile") or {}).get("id", "")
        if not fid:
            continue
        out.append({
            "sentence": it.get("text", ""),
            "word_list": [],
            "translation": "",                            # media endpoint ships no gloss
            "image": "",
            "sound": KOTU_AUDIO_BASE + fid,
            "title": (it.get("video") or {}).get("title", "kotu"),
            "id": it.get("id", ""),
            "sentence_with_furigana": "",
        })
    return out


# ──────────────────────────── filtering + i+1 scoring ────────────────────────────────

def _is_kanji(c):
    return "一" <= c <= "鿿" or c == "々"


# Honorifics that turn a noun into a proper name (紅葉くん = "Momiji", not "autumn leaves").
NAME_MARKERS = ("くん", "ちゃん", "さん", "様", "氏", "先輩", "君")
# A candidate that trails off on one of these reads broken and its clip cuts mid-thought:
# a comma, or a bare case/topic particle with no verb after it (…彼女が, …文芸書、).
# Deliberately NOT here: sentence-final particles that end real utterances (よ ね か な
# さ わ ぞ の), and て/で — a bare te-form is a complete casual request (死なないで).
FRAGMENT_TAILS = set("、,がをはにとへも")
# Subtitle brackets: speaker labels （聖南） and sound/stage captions （怯える声）.
BRACKETED_RE = re.compile(r"[（(][^（）()]*[）)]")
# Idioms where the target carries a non-literal meaning that mis-teaches the word.
IDIOM_BLOCKLIST = {"呆れる": ("聞いて呆れる",)}


def looks_misleading(sentence, target_word):
    """True if every occurrence of the target is glued into a kanji compound
    (攻撃抑制 for 抑制, 戦略級 for 戦略), reads as a name (紅葉くん), or sits inside a
    blocklisted idiom — i.e. the sentence would mis-teach the word."""
    s = sentence.replace(" ", "").replace("　", "")
    for idiom in IDIOM_BLOCKLIST.get(target_word, ()):  # idiom check on raw text
        if idiom.replace(" ", "") in s:
            return True
    clean_occurrence = False
    i = s.find(target_word)
    while i != -1:
        after_pos = i + len(target_word)
        before = s[i - 1] if i > 0 else ""
        after = s[after_pos] if after_pos < len(s) else ""
        # Compound-glue only counts when the kanji of the TARGET butts against another
        # kanji: 攻撃|抑制 (kanji before a kanji-initial target) or 戦略|級 (kanji-final
        # target before a kanji). A kana-ending verb followed by a kanji word —
        # 和らげる|為, 整える|事 — is normal grammar, NOT a compound.
        prefix_glue = _is_kanji(before) and _is_kanji(target_word[0])
        suffix_glue = _is_kanji(target_word[-1]) and _is_kanji(after)
        named = any(s[after_pos:].startswith(m) for m in NAME_MARKERS)
        if not prefix_glue and not suffix_glue and not named:
            clean_occurrence = True
            break
        i = s.find(target_word, i + 1)
    return not clean_occurrence


_KATA = re.compile(r"^[ァ-ヶー・]+$")
_CALL_AFTER = " ！!？?、～〜ーっッ…"


def names_a_character(spoken, target_word, sentence=""):
    """True when the word is only a character's NAME in this line, never the word itself:
    every occurrence tokenizes as a person's name (固有名詞,人名), or (for a katakana word) is called out
    the way a name is: ガッツ！, ガッツ、おいで, a line that is just the word.
    A line whose speaker label IS the word (（ガッツ）ガッツか…) is a character's line: the
    label is gone from `spoken` (BRACKETED_RE), so the raw `sentence` is checked for it."""
    for label in BRACKETED_RE.findall(sentence or ""):
        if label[1:-1].strip() == target_word:
            return True
    toks = analyze.tokenize(spoken)
    hits = [t for t in toks if target_word in (t[0], t[1], t[2])]
    # 人名 only: Sudachi files some plain loanwords as 固有名詞,一般 (テンプレ), which are words.
    if hits and all(t[4].startswith("名詞,固有名詞,人名") for t in hits):
        return True
    if not _KATA.match(target_word):
        return False
    s = spoken.replace("　", " ").strip()  # a subtitle's space is a pause: keep it as a boundary
    i, called, plain = s.find(target_word), 0, 0
    while i != -1:
        before = s[i - 1] if i else ""
        after = s[i + len(target_word):i + len(target_word) + 1]
        at_start = not before or before in " 。！!？?、…「『"
        if at_start and (not after or after in _CALL_AFTER):
            called += 1
        else:
            plain += 1
        i = s.find(target_word, i + 1)
    return called > 0 and plain == 0


def cut_mid_line(spoken):
    """True when a subtitle line was cut off at either end, which the audio-only corpora
    (kotu) do: it opens on a bare particle (は、日ざしを…) or stops on a verb's 連用形 with
    nothing after it (…揺さぶられてい), or on one stray kana (…熱を遮るこ). Kept narrow:
    でも/って/という openers and …んで/…もので endings are whole lines.
    お/ご + 連用形 (どうぞお入り) is a whole request."""
    line = spoken.strip()
    if re.match(r"^(を|[はがにへも][、,\s　])", line):
        return True
    toks = [t for t in analyze.tokenize(line) if not t[4].startswith(("補助記号", "空白"))]
    if not toks:
        return False
    last = toks[-1]
    if re.fullmatch(r"[ぁ-ゖ]", last[0]) and last[4].startswith("名詞"):
        return True  # one stray kana Sudachi could only call a noun: 熱を遮るこ(と)
    if last[4].startswith("動詞") and "連用形" in last[4]:
        return not (len(toks) > 1 and toks[-2][0] in ("お", "ご", "御"))
    return False


def score_candidate(ex, target_word, known, require_image=True):
    """Return (rank_tuple, extra_unknowns, bare_token, i_level) for an example,
    or None if the candidate should be dropped outright.

    `known` is (intervals, norm_intervals, mature_stems, threshold). `require_image`
    is True for the screenshot-bearing source (Nadeshiko) and False
    for the audio-only web corpora (sentencesearch / kotu), which legitimately ship a
    clip but no image."""
    intervals, norm_intervals, mature_stems, threshold = known
    sentence = ex.get("sentence", "")
    n = jp_len(sentence)
    if not (LEN_MIN <= n <= LEN_MAX):
        return None
    tail = sentence.rstrip(" 　…‥.")
    if tail and tail[-1] in FRAGMENT_TAILS:
        return None  # trails off mid-clause — the docs' fragment rule, enforced
    if not ex.get("sound"):
        return None  # every card needs at least native audio
    if require_image and not ex.get("image"):
        return None  # image-bearing sources must ship a screenshot
    if target_word not in sentence:
        return None
    # A bracketed caption is a sound effect or stage direction, not speech: （怯える声）
    # is a frightened noise, so the clip never voices the word. The
    # target must survive outside every bracket, in a spoken line long enough to stand.
    spoken = BRACKETED_RE.sub("", sentence)
    if target_word not in spoken or jp_len(spoken) < LEN_MIN:
        return None
    if looks_misleading(sentence, target_word):
        return None  # compound-glued, a proper name, or a mis-teaching idiom
    if names_a_character(spoken, target_word, sentence):
        return None  # the word is only a character's name here (ガッツ the dog)
    if cut_mid_line(spoken):
        return None  # the line was cut off at its start or end

    word_list = ex.get("word_list", [])
    bare_token = target_word in word_list  # standalone, not glued into a compound

    # Count content words OTHER than the target that the learner doesn't yet know.
    # Tokenize the sentence with any leading subtitle speaker label stripped — the label
    # is not vocabulary, and the CARD still gets the sentence verbatim (see below, we
    # store ex["sentence"], not this).
    extra_unknowns = []
    for surface, lemma, normalized, reading, pos in analyze.tokenize(
            analyze.strip_speaker_labels(sentence)):
        if not analyze.is_content_word(pos):
            continue
        if analyze.is_proper_noun(pos):
            continue  # a name is context, not a word to learn — don't charge it as load
        if not analyze.is_card_worthy(lemma):
            continue
        if target_word in (lemma, surface, normalized):
            continue
        # Parity with audiobook_scan.scan_note(): a token that is PART of the target is
        # the target, not extra load (門違い inside お門違い).
        if lemma in target_word or surface in target_word:
            continue
        if intervals.get(lemma, 0) >= threshold:
            continue
        if normalized and norm_intervals.get(normalized, 0) >= threshold:
            continue
        stem = analyze.extract_kanji_stem(lemma)
        if stem and stem in mature_stems:
            continue
        extra_unknowns.append(lemma)

    n_extra = len(extra_unknowns)
    i_level = f"i{min(n_extra + 1, 9)}"  # target is the +1 by definition
    # Rank: fewest other-unknowns first, then bare token, then closest to sweet length.
    rank = (n_extra, 0 if bare_token else 1, abs(n - LEN_SWEET))
    return rank, extra_unknowns, bare_token, i_level


# Human-facing page per tier, for the card's `source_url`. The API endpoints above are
# not browsable, so these are the pages a person would open to see the sentence in context.
# A tier with no browsable per-word page returns "" — and "" is meaningful: it CLEARS a
# stale URL rather than leaving the card attributing its new sentence to the old source.
SOURCE_PAGE = {
    "nadeshiko":      "https://nadeshiko.co/search/sentence?query={q}",
    "kotu":           "https://kotu.io/search?q={q}",
    "sentencesearch": "https://sentencesearch.neocities.org/",
}


def source_page_url(source, word):
    """The browsable page for the form that actually found this sentence.

    Keyed on the QUERY FORM, not the card's word field: the ladder may have found the
    sentence under a deinflected form, and a link to a form the corpus doesn't index is
    worse than no link."""
    tmpl = SOURCE_PAGE.get(source, "")
    if not tmpl:
        return ""
    return tmpl.format(q=urllib.parse.quote(word))


def score_examples(examples, word, known, exclude_norm, source, require_image=True):
    """Score + sort a tier's raw examples. `exclude_norm` drops a candidate identical to
    a sentence we already have (replace mode passes the card's current sentence — an
    identical hit is not an improvement, so the word is reported as a genuine miss)."""
    scored = []
    # A show where the word is a character's name (its speaker label, or the word called
    # out as a name) uses it as that name in its other lines too. Drop every line from such a
    # title.
    named_in = set()
    for ex in examples:
        sent = ex.get("sentence", "")
        if ex.get("title") and word in sent and names_a_character(
                BRACKETED_RE.sub("", sent), word, sent):
            named_in.add(ex["title"])
    for ex in examples:
        if exclude_norm and norm(ex.get("sentence", "")) == exclude_norm:
            continue
        if ex.get("title") in named_in:
            continue
        res = score_candidate(ex, word, known, require_image=require_image)
        if res is None:
            continue
        rank, extra, bare, i_level = res
        scored.append({
            "rank": rank,
            "new_sentence": _BIDI.sub("", ex["sentence"]),  # never write the invisible marks
            "sentence_with_furigana": ex.get("sentence_with_furigana", ""),
            "translation": ex.get("translation", ""),
            "image_url": ex.get("image", ""),
            "sound_url": ex.get("sound", ""),
            "title": ex.get("title", ""),
            "hit_id": ex.get("id", ""),
            "source": source,
            "source_url": source_page_url(source, word),
            "i_level": i_level,
            "extra_unknowns": extra,
            "bare_token": bare,
        })
    scored.sort(key=lambda c: c["rank"])
    return scored


# ─────────────────────────── query forms (the inflection ladder) ─────────────────────

# Grammatical tails: what a word field carries on top of the word itself.
INFLECTION_POS = ("助詞", "助動詞")


# A word field can carry a disambiguator or a pattern marker the corpora never index:
# 余り (2), 余り（2）, ～を～とする. Strip them before anything else.
_DISAMBIG = re.compile(r"\s*[（(]\s*[0-9０-９]+\s*[）)]\s*$")


def _clean_word(word):
    w = _DISAMBIG.sub("", (word or "").strip())
    return w.strip("～〜~ ")


def _kata_to_hira(s):
    return "".join(chr(ord(c) - 0x60) if "ァ" <= c <= "ヶ" else c for c in s or "")


def query_forms(word, reading=None):
    """The search forms to try for a card's word field, in order, deduped.

    A word field is whatever was typed while mining, so it routinely carries a copula or
    an inflection the corpora never index verbatim: おかど違いだ, 爽快だ, 猟奇的な,
    撒き散らしながら, 突っ伏した, 口下手ではありますが. Searching only the literal field
    would report all of those as misses when the bare word is one query away.

    Three forms, in escalating aggressiveness:
      1. the word exactly as written
      2. the word with trailing 助詞/助動詞 dropped   (爽快だ → 爽快, 撒き散らしながら → 撒き散らし)
      3. truncated at the FIRST 助詞/助動詞, with the last kept token deinflected via
         dictionary_form()  (撒き散らしながら → 撒き散らす, 口下手ではありますが → 口下手),
         plus normalized_form() when it differs (こもった → こもる, then 籠もる)

    Form 3 truncates at the first grammatical token rather than reaching for a "content
    head" anywhere in the string, which keeps it from proposing a mid-word fragment:
    おかど違いだ tokenizes as お+かど+違い+だ, and a head-first rule would have searched
    かど — a real, unrelated word that returns plenty of hits and would have swapped in a
    sentence teaching the wrong thing.

    Two more:
      0. the field cleaned of a disambiguator / pattern marker first (余り (2) → 余り), since
         "余り (2)" verbatim matches nothing anywhere
      4. LAST, the all-kana spelling (the card's `reading` when the caller passes it, else
         Sudachi's reading of a single-token word), because dialogue writes many words in
         kana: 漱ぐ is almost always すすぐ, 言い付け often 言いつけ/いいつけ. It goes last
         because a kana query can hit a homophone; curation checks the sense.

    This still does NOT reach kana→kanji spellings. Sudachi normalizes おかど違い to 御かど違い,
    not お門違い, so that jump stays a manual probe, which is why a miss prints every form
    it tried.
    """
    forms, seen = [], set()

    def add(f):
        f = (f or "").strip()
        if f and f not in seen:
            seen.add(f)
            forms.append(f)

    add(word)
    word = _clean_word(word) or word
    add(word)
    try:
        toks = analyze.tokenize(word)
    except Exception:  # noqa: BLE001 — a tokenizer failure just means "search it verbatim"
        toks = []

    def add_kana():
        kana = _kata_to_hira(reading) if reading else ""
        if not kana and len(toks) == 1:
            kana = _kata_to_hira(toks[0][3])
        if kana and kana != word and re.search(r"[一-龯々]", word):
            add(kana)

    if len(toks) < 2:
        add_kana()
        return forms

    def is_tail(tok):
        return any(tok[4].startswith(p) for p in INFLECTION_POS)

    # 2 — drop the trailing grammatical tokens.
    end = len(toks)
    while end and is_tail(toks[end - 1]):
        end -= 1
    if end:
        add("".join(t[0] for t in toks[:end]))

    # 3 — cut at the first grammatical token and deinflect the last token kept.
    head = 0
    while head < len(toks) and not is_tail(toks[head]):
        head += 1
    if head:
        prefix = "".join(t[0] for t in toks[:head - 1])
        _surface, lemma, normalized, _reading, _pos = toks[head - 1]
        add(prefix + (lemma or _surface))
        if normalized and normalized != lemma:
            add(prefix + normalized)
    add_kana()
    return forms


# ───────────────────────────────── the cascade ───────────────────────────────────────

class Sources:
    """Everything the cascade needs, loaded once and reused across a whole word list:
    the known-word set, the Nadeshiko key, the sentencesearch corpus.

    Build it with `load(cfg)`. Both replace_search and find_sentences do this once at
    startup so a 40-word run doesn't rescan the collection or re-download a corpus 40x."""

    def __init__(self, known, nadeshiko_key, ss_data):
        self.known = known
        self.nadeshiko_key = nadeshiko_key
        self.ss_data = ss_data

    @classmethod
    def load(cls, cfg, refresh_known=False, verbose=True):
        analyze.KNOWN_INTERVAL_THRESHOLD = cfg["known_words"].get("interval_threshold", 21)

        def say(msg):
            if verbose:
                print(msg, file=sys.stderr)

        nadeshiko_key = os.environ.get("NADESHIKO_API_KEY") or ""
        say("Nadeshiko: enabled" if nadeshiko_key
            else "Nadeshiko: off (no NADESHIKO_API_KEY), so no pictures from the cascade")

        say("Loading known-word set (cached)…")
        intervals, norm_intervals = analyze.get_known_intervals(cfg, force_refresh=refresh_known)
        mature_stems = analyze.load_mature_kanji_stems(intervals)
        known = (intervals, norm_intervals, mature_stems, analyze.KNOWN_INTERVAL_THRESHOLD)

        say("Loading sentencesearch corpus (cached)…")
        ss_data = load_sentencesearch(cfg)
        say(f"sentencesearch: {len(ss_data)} sentences" if ss_data
            else "sentencesearch: unavailable")
        say("kotu.io: enabled (live API)")
        return cls(known, nadeshiko_key, ss_data)


def best_for_word(word, sources: Sources, exclude_sentence="", top=3, reading=None):
    """THE sentence engine. For each of the word's `query_forms`, walk the canonical
    source order, stopping at the first TIER that yields an i+1 sentence (a harder hit is
    kept, and the cascade goes on looking for an i+1 one; the best by rank wins) — and if
    no tier yields anything usable, retry the whole cascade on the next FORM.

    Every returned candidate carries `query_form`: which spelling actually found it.
    When that differs from the card's word field, the caller surfaces it (the word field
    probably wants renaming).

    `exclude_sentence` is dropped from the results (replace mode passes the card's
    current sentence; new-card mining passes nothing). Empty list = a genuine miss —
    no corpus has a clean, i+1-appropriate sentence for ANY form of this word. Callers
    report the forms tried by calling `query_forms(word)` themselves."""
    ex_norm = norm(exclude_sentence)
    known = sources.known

    for i, form in enumerate(query_forms(word, reading)):
        if i:
            time.sleep(REQUEST_DELAY)  # a retry is another round of corpus requests
        scored = []

        def tier(name, fetch, require_image=True):
            # A tier is asked only while no i+1 hit is in hand. A harder hit does not stop
            # the cascade: a later tier may still have an i+1 one, and an i+1 sentence
            # keeps the card in the main deck. Hits merge and
            # sort by rank (fewest extra unknowns first); a tie keeps the earlier tier.
            nonlocal scored
            if any(c["i_level"] == "i1" for c in scored):
                return
            try:
                more = score_examples(fetch(), form, known, ex_norm, name,
                                      require_image=require_image)
            except Exception as e:  # noqa: BLE001 — a dead tier must not kill the cascade
                print(f"  · {form} — {name} error: {e}", file=sys.stderr)
                return
            scored = sorted(scored + more, key=lambda c: c["rank"])

        if sources.nadeshiko_key:
            tier("nadeshiko", lambda: nadeshiko_search(form, sources.nadeshiko_key))
        if sources.ss_data:
            tier("sentencesearch",
                 lambda: sentencesearch_examples(form, sources.ss_data), require_image=False)
        tier("kotu", lambda: kotu_search(form), require_image=False)

        if scored:
            for c in scored:
                c["query_form"] = form
            return scored[:top]

    return []
