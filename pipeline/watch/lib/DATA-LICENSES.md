# Third-party data in this folder

The repo's MIT licence does not cover the files below. Each keeps its own licence.

## words-dict.txt.gz: CC BY-SA 4.0

- **Source**: [JMdict](https://www.edrdg.org/wiki/index.php/JMdict-EDICT_Dictionary_Project), the property of the
  [Electronic Dictionary Research and Development Group](https://www.edrdg.org/) (EDRDG), used in conformance with the
  Group's [licence](https://www.edrdg.org/edrdg/licence.html). Taken through the `jmdict-eng` JSON of
  [jmdict-simplified](https://github.com/scriptin/jmdict-simplified/releases), December 2026.
- **Licence**: [Creative Commons Attribution-ShareAlike 4.0](https://creativecommons.org/licenses/by-sa/4.0/). This file
  is a derived work, so it is under the same licence: if you change it and pass it on, keep that licence and this credit.
- **Changes**: made by `../words-dict.py`. It keeps about 165,000 written forms with their kana readings and a one-letter
  mark (the script says what each mark means), chosen by how the Sudachi tokenizer splits them. Meanings, examples and
  everything else are left out, and the script's list of phrases that are not one word in speech is removed.

## n5.csv, n4.csv: MIT

- **Source**: [jamsinclair/open-anki-jlpt-decks](https://github.com/jamsinclair/open-anki-jlpt-decks), `src/n5.csv` at
  commit `9b20cfa` and `src/n4.csv` at commit `800c9ba` (both July 2023).
- **Changes**: none.
- **Where that data comes from**: the project says its decks were taken from
  [chyyran/jlpt-anki-decks](https://github.com/chyyran/jlpt-anki-decks), which were based on the JLPT lists of
  tanos.co.uk (Jonathan Waller). Other projects that use those lists state that he shares them under Creative Commons BY.
- **Licence text** (as in that repository):

> MIT License
>
> Copyright (c) 2020 Jamie Sinclair
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
> documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
> rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
> persons to whom the Software is furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
> Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
> WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
> COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
> OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Downloaded at setup, not in this repo

- SudachiPy and SudachiDict core (`../sudachi-setup.sh`): Apache 2.0, by Works Applications. The dictionary's own LEGAL
  file covers the data inside it.
- kuromoji (`npm ci`): Apache 2.0, with the IPADIC dictionary under its own terms (`NOTICE.md` in the package).
