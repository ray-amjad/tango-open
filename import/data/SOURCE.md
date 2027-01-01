# Pitch accent data

`kanjium_data.tsv` — word ⇥ reading ⇥ downstep list. It is `data/source_files/raw/accents.txt` from the
[Kanjium project](https://github.com/mifunetoshiro/kanjium), unchanged, under
[CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Attribution, in the words the project asks for:

> The pitch accent notation, verb particle data, phonetics, homonyms and other additions or modifications to EDICT,
> KANJIDIC or KRADFILE were provided by Uros O. through his free database.

This file stays under CC BY-SA 4.0. The repo's MIT licence does not cover it.

## More pitch accents (optional, downloaded on your machine, not in this repo)

`import/pitch_backfill.py` fills notes that Kanjium has no accent for. It downloads into `import/.cache/pitch/`:

- Wadoku XML export (https://www.wadoku.de, CC BY-SA 3.0)
- UniDic (`pip install fugashi unidic`, `python -m unidic download`; BSD/GPL/LGPL)
- OpenJTalk (`pip install pyopenjtalk-plus`): a rule-based guess, drawn dashed in the app
