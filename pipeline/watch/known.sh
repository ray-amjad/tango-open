#!/usr/bin/env bash
# usage: known.sh   -> what the learner knows today, from their cards in Tango plus JLPT N5/N4
#   lib/snap.json          every note with its card state
#   lib/known.json         words of their review cards and of those cards' sentences, + N5/N4 (coverage, i+1 checks)
#   lib/targets.json       words waiting in the new-card queue
#   lib/known-words.json   the same knowledge in the word splitter's forms (`new` on transcript lines)
set -euo pipefail
cd "$(dirname "$0")"
node snapshot.mjs
node lib/lex.mjs
node lib/addjlpt.mjs
node known-words.mjs
