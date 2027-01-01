#!/usr/bin/env python3
"""Checks for replace mode's card picking and candidate filters. Needs sudachipy.
Every sentence here is made up. Run: python3 scripts/test_replace_rules.py"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import _sources
import replace_search as rs

ok = fail = 0
KNOWN = ({}, {}, set(), 21)


def check(name, got, want):
    global ok, fail
    if got == want:
        ok += 1
        print("  OK  ", name)
    else:
        fail += 1
        print("  FAIL", name, "got", got, "want", want)


print("asks_for_sentence:")
for t, w in [("Find a better sentence.", True), ("please get a different sentence, this one stops halfway", True),
             ("need a new sentence", True), ("例文を変えて", True), ("this sentence is too short", True),
             ("Sentence too long", True), ("use a shorter one", True), ("sentence is a fragment", True),
             ("Sentence audio is bad.", False), ("What does the explanation audio say?", False),
             ("The sentence is hard to hear", False), ("The pitch looks off", False),
             ("Is there a card for the other verb", False), ("I already know this word", False)]:
    check(repr(t), rs.asks_for_sentence({"ai_instructions": t}), w)

print("names_a_character:")
for s, w, want in [("ガッツ！", "ガッツ", True), ("ガッツ、こっちだよ！", "ガッツ", True), ("ねえ ガッツ！ ごはんの時間だよ", "ガッツ", True),
                   ("新人にはガッツがある", "ガッツ", False), ("ガッツを見せてください", "ガッツ", False),
                   ("ガッツ！ 今年のチームにはガッツが足りない", "ガッツ", False),
                   ("田中さんが来た", "田中", True), ("この炭はよく燃える", "炭", False), ("テンプレどおりの返事", "テンプレ", False)]:
    check(f"{s} / {w}", _sources.names_a_character(s, w), want)
check("speaker label is the word", _sources.names_a_character("ガッツは朝から元気だな", "ガッツ", "（ガッツ）ガッツは朝から元気だな"), True)
check("speaker label is someone else", _sources.names_a_character("ガッツを見せてください", "ガッツ", "（田中）ガッツを見せてください"), False)

r = _sources.score_examples([{"sentence": "\u202a週末に店を畳む準備をした\u202c", "sound": "x", "image": "y", "word_list": ["畳む"]}],
                            "畳む", KNOWN, "", "nadeshiko")
check("new_sentence has no invisible marks", r and r[0]["new_sentence"], "週末に店を畳む準備をした")

print("cut_mid_line:")
for t, want in [("強い風で看板がずっと揺さぶられてい", True), ("は、水をたくさん飲むことが大事です。", True),
                ("窓を閉めて部屋に入る熱を遮るこ", True), ("少しだけ待って", False), ("早めにそう言ってくれ", False),
                ("どうぞお入り", False), ("休みの日は 庭の手入れもしますよ", False),
                ("こういう地味な作業って、意外と楽しいよねー", False), ("すみません　お茶を１杯くれ", False)]:
    check(t, _sources.cut_mid_line(t), want)

print("score_examples drops a show where the word is a name:")
exs = [{"sentence": "（ガッツ）ガッツは朝から元気だな", "title": "ShowA", "sound": "x", "image": "y"},
       {"sentence": "きのう　ガッツに　靴下を　隠されたんだ", "title": "ShowA", "sound": "x", "image": "y"},
       {"sentence": "新しいコーチには本当にガッツがあるな", "title": "ShowB", "sound": "x", "image": "y"}]
r = _sources.score_examples(exs, "ガッツ", KNOWN, "", "nadeshiko")
check("only ShowB is left", [c["title"] for c in r], ["ShowB"])

print(f"\n{ok} passed, {fail} failed")
sys.exit(1 if fail else 0)
