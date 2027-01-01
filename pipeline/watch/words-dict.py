#!/usr/bin/env python3
"""lib/words-dict.txt.gz: what a learner's dictionary (JMdict) knows and Sudachi splits. Rebuild only on purpose (a new
JMdict or a new Sudachi dictionary):  ./sudachi-setup.sh && python3 words-dict.py <jmdict-eng-….json>
The JSON is the "jmdict-eng" file of github.com/scriptin/jmdict-simplified/releases. JMdict is the property of the
Electronic Dictionary Research and Development Group (edrdg.org), used under its licence (CC BY-SA 4.0).

One line per word: word TAB mark+readings.
  (none) or *  a compound with kanji or katakana that Sudachi splits, alone or in a line (* = JMdict calls it common): 赤の他人
  =            an adverb, conjunction, pronoun or i-adjective it splits: なんか, 別に, もったいない
  # or +       a listed number with counter, or a fixed expression with a restricted shape
  ~            a noun made from a verb, whole in Sudachi but named after the verb: 話し合い (not 話し合う)
"""
import gzip
import json
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "lib", "sudachi"))
from sudachipy import Dictionary, SplitMode  # noqa: E402

tk = Dictionary(dict="core").tokenizer()
KANJI_KATA = re.compile("[一-鿿々〆ヶァ-ヺ]")
KANJI = re.compile("[一-鿿々〆ヶ]")
PLAIN = re.compile("^[぀-ヿ一-鿿々〆ヶー]+$")
GODAN = dict(zip("いきぎしちにびみり", "うくぐすつぬぶむる"))
# Listed, but in talk they are mostly two words that happen to stand side by side, or a phrase whose parts are tapped one by one.
NOT_WORDS = set(
    "そうだ そうです 今日は ために ところで ところが ところを やった いいや 二人とも ものの せずに 中でも ことがない 時には"
    " たびに なんと 実際は くせに なりに わけがない 夢にも 中にも ともに 可能性が高い 驚くほど 誰にでも でしかない 言いようがない"
    " 普段から 心から 後から なくてはならない こいつら あいつら それら これら そうすれば そうしたら うちの人 下の子 上の子 一人の時間"
    " 所が 所で 為に 今は 一円 この前 もう無理 仲いい 何に 本書 あのね おいおい ここに どうと せんと これはと 末に 好きなように 自分のために 年後 何もない 大きに しようもない ことに ときには いいね あとから ほかに それでは".split()
)
# Start extra classes
def add_extra(out, word):
    """Keep number spellings distinct. A listed 一年 does not by itself license 3年."""
    for k in word["kanji"]:
        text = k["text"]
        number = re.fullmatch(r"[一二三四五六七八九十1-9１-９](?:年|回|個|枚|本|歳|才|秒|週|冊|杯|匹|人|[かカケ箇ヶヵ]月)", text)
        # Lexicalized noun/adverb shapes and paired contrast.
        fixed = re.fullmatch(r"(?:[こそあど]の通り|.+たい放題|[^も]+くも[^も]+くも|[上下]の子)", text)
        if not (number or fixed) or set(k["tags"]) & {"sK", "oK", "iK"}:
            continue
        pos = {p for s in word["sense"] if "*" in s["appliesToKanji"] or text in s["appliesToKanji"]
               for p in s["partOfSpeech"]}
        if not pos & ({"n"} if number else {"n", "adv", "adj-no", "exp"}):
            continue
        reads = [r["text"] for r in word["kana"] if "*" in r["appliesToKanji"] or text in r["appliesToKanji"]]
        if reads and not out.get(text, "").startswith(("#", "+")):
            out[text] = ("#" if number else "+") + ",".join(reads)
# End extra classes

words = json.load(open(sys.argv[1], encoding="utf-8"))["words"]
out, verbs, nouns = {}, set(), {}
split = lambda t: list(tk.tokenize(t, SplitMode.C))  # noqa: E731

for w in words:
    pos = {p for s in w["sense"] for p in s["partOfSpeech"]}
    kana = [r["text"] for r in w["kana"]]
    usually_kana = not w["kanji"] or any("uk" in s["misc"] for s in w["sense"])
    for k in w["kanji"] + w["kana"]:
        t = k["text"]
        if any(p.startswith("v") for p in pos):
            verbs.add(t)
        written = k in w["kanji"]
        if written and pos & {"n", "vs", "adj-no"}:
            nouns.setdefault(t, kana)
        if not (2 <= len(t) <= 12 and PLAIN.match(t)) or t in NOT_WORDS or {"sK", "oK", "iK", "sk", "ok", "ik"} & set(k["tags"]):
            continue
        readings = [r["text"] for r in w["kana"] if "*" in r["appliesToKanji"] or t in r["appliesToKanji"]][:4] if written else [t]
        m = None
        small = pos & {"adv", "conj", "int", "adj-i", "pn", "adj-pn"} and (written or usually_kana or k["common"])
        # Sudachi may know it alone and still split it in a line (めった|に), so these are listed either way.
        if small and (k["common"] or (pos & {"adv", "adj-i"} and len(t) >= 3 and re.search("(に|と|でも|もない)$", t))):
            m = split(t)
            if (len(m) > 1 or re.search("[にとかもや]$|ない$", t)) and m[0].part_of_speech()[0] not in ("助詞", "助動詞") and not any(x.part_of_speech()[0] == "動詞" for x in m):
                out[t] = "=" + ",".join(readings)
                continue
        if not KANJI_KATA.search(t) or pos <= {"exp"} or re.match("(この|その|あの|ある|どの)", t) or (t[-1] == "て" and "exp" in pos):
            continue
        m = m or split(t)
        # Phrases with a particle inside (気にする) stay split; の (赤の他人) and て (ついて行く) join.
        inner = [x for x in m[1:] if x.part_of_speech()[0] in ("助詞", "助動詞")]
        # Whole when alone, but made of parts, so a line may still split it (と|推し|活|と); and 得する, 損する.
        parts = len(m) == 1 and KANJI.search(t) and (len(m[0].split(SplitMode.A)) > 1 or len(split(f"と{t}と")) > 3)
        one_kanji_verb = len(t) == 3 and t.endswith("する") and KANJI.match(t[0]) and k["common"]
        if not (1 < len(m) <= 5 or parts or one_kanji_verb) or any(x.surface() not in ("の", "て") for x in inner):
            continue
        if t not in out:
            out[t] = ("*" if k["common"] else "") + ",".join(readings)
for t, r in nouns.items():
    polite = t[0] in "おご御" and len(t) > 2 and t[-1] in GODAN
    if KANJI.search(t) and out.get(t, "~")[0] != "=" and (t[:-1] + GODAN.get(t[-1], "\0") in verbs or polite) and len(split(t)) <= (2 if polite else 1):
        out[t] = "~" + ",".join(r[:2])
for word in words:
    add_extra(out, word)
text = "".join(f"{w}\t{r}\n" for w, r in sorted(out.items()))
with open(os.path.join(HERE, "lib", "words-dict.txt.gz"), "wb") as f:
    f.write(gzip.compress(text.encode(), 9, mtime=0))
print(len(out), "words")
