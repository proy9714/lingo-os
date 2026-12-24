# Word forms

Which word each form belongs to ("ging" → gehen) and what kind of word it is, for the commonest words of each language;
for Japanese and Chinese, also how likely each piece is, to split text written without spaces. The Android app reads
them to tell how much of a text you know (`frontend/src/local/forms.ts`).

Written by `lingo phone forms` (`backend/app/languages/word_forms.py`) from:

* [Wiktionary](https://www.wiktionary.org/) through [kaikki.org](https://kaikki.org/) and the
  [wty dictionaries](https://huggingface.co/datasets/daxida/wty-release): forms, kinds of words and example sentences,
  [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/);
* for Japanese, the example sentences in [Jitendex](https://jitendex.org/) (CC BY-SA 4.0), most of them from
  [Tatoeba](https://tatoeba.org/) (CC BY 2.0), read with UniDic;
* [wordfreq](https://github.com/rspeer/wordfreq) (CC BY-SA 4.0): which words are common.

Changes: reduced to a form, its word and its kind. These files are CC BY-SA 4.0 too.
