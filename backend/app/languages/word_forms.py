"""The words of a language in all their forms, as a small table the phone carries (frontend/public/forms/<lang>.txt).

The phone has no language model, so it can't tell by itself that "ging" is "gehen". This works it out once, here, for the
commonest words and the forms of the common ones, from two public sources and no data of yours:

* the language's Wiktionary dictionary (the one the app downloads): which words are forms of which, and what kind of word
  each is;
* the dictionary's own example sentences, read by the computer's word splitter for the language: which of several
  readings is the usual one ("parte" is nearly always the part, seldom "partir").

A reading the splitter gives counts only when the dictionary knows it as a word, so its slips don't get into the table.

Each line is one word: its kind, the word, then its other forms, separated by tabs ("V⇥gehen⇥geht⇥ging⇥gegangen").
Kinds: N noun, V verb, A adjective, D adverb, I interjection (words worth learning); F function word; P name. A
lower-case kind means the word as written isn't itself usually read this way ("v⇥sein…" is only listed for its forms).

Japanese and Chinese (_segmented) have more columns: first how likely each kind is after each other, then a line per
written piece with its kind, how unlikely it is, its word, base form and reading.
"""

from __future__ import annotations

import json
import math
import re
import zipfile
from collections import Counter, defaultdict
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Iterator

from app.languages.base import Token
from app.languages.frequency import key, rank_of, top_words

KINDS = {"NOUN": "N", "VERB": "V", "ADJ": "A", "ADV": "D", "INTJ": "I", "PROPN": "P"}  # anything else: F
DICTIONARY_KINDS = {"n": "N", "v": "V", "adj": "A", "adv": "D", "intj": "I", "name": "P"}
SEGMENTED = ("ja", "zh")  # written without spaces: their table is for splitting text too (_segmented)
SCRIPTS = ("hi", "bn", "ar")  # split by rule, with the dictionary's word forms (script_pack.py)
CYRILLIC = re.compile(r"[а-яё]", re.I)
# Dictionaries that list many forms as words of their own ("ha: third person of avere") or not at all: there the splitter
# is believed when most of its readings name a word the dictionary has
GAPS = ("it", "ro")
HANJA = re.compile(r"[㐀-鿿]")
COMMON = 8000  # words this common also bring the forms that aren't in the frequency list themselves
BATCH = 50
MIN_SHARE = 0.3  # of a word's readings that the dictionary must agree with for them to decide
MAX_EXAMPLES = 15_000
MAX_EXAMPLE = 300  # characters: longer ones are quotations, often from old books


@dataclass
class Source:
    """What the dictionary says, by the word as it's listed there."""

    kinds: dict[str, list[str]] = field(default_factory=lambda: defaultdict(list))  # words with a meaning of their own
    forms: dict[str, list[str]] = field(default_factory=lambda: defaultdict(list))  # a form → the words it's a form of
    examples: list[str] = field(default_factory=list)


def _plain(node: Any) -> str:
    if isinstance(node, str):
        return node
    if isinstance(node, list):
        return "".join(_plain(n) for n in node)
    if isinstance(node, dict) and node.get("tag") != "rt":  # (the small reading over a Japanese word isn't text)
        return _plain(node.get("content", ""))
    return ""


def _examples(node: Any) -> Iterator[str]:
    if isinstance(node, list):
        for n in node:
            yield from _examples(n)
    elif isinstance(node, dict):
        if isinstance(node.get("data"), dict) and node["data"].get("content") == "example-sentence-a":
            yield _plain(node.get("content"))
        else:
            yield from _examples(node.get("content"))


def _unstressed(word: str) -> str:
    """Russian dictionaries mark the stress (Москва́); texts don't."""
    return word.replace("\u0301", "") if CYRILLIC.search(word) else word


def _resolve(source: Source) -> Source:
    """Forms of forms (идет → идёт → идти) lead to the word itself."""
    for word, lemmas in source.forms.items():
        out: list[str] = []
        for lemma in lemmas:
            further = source.forms.get(lemma, []) if lemma not in source.kinds else []
            out += [f for f in further if f in source.kinds] or [lemma]
        source.forms[word] = [x for x in dict.fromkeys(out) if x != word]
    return source


def read_dictionary(path: Path) -> Source:
    source = Source()
    seen: set[str] = set()
    with zipfile.ZipFile(path) as z:
        for name in sorted(n for n in z.namelist() if n.startswith("term_bank")):
            for term, _reading, tags, _rules, _score, glossary, *_ in json.loads(z.read(name)):
                term, own = _unstressed(term), False
                for item in glossary:
                    if isinstance(item, list) and len(item) == 2 and isinstance(item[0], str):
                        lemma = _unstressed(item[0])
                        if lemma and lemma != term and " " not in lemma and lemma not in source.forms[term]:
                            source.forms[term].append(lemma)
                    else:
                        own = True
                        for example in _examples(item):
                            example = _unstressed(" ".join(example.split()))
                            if 8 <= len(example) <= MAX_EXAMPLE and example not in seen:
                                seen.add(example)
                                source.examples.append(example)
                if own and (first := (tags or "").split(" ")[0]) != "non-lemma":
                    kind = DICTIONARY_KINDS.get(first, "F")
                    if kind not in source.kinds[term]:
                        source.kinds[term].append(kind)
    return _resolve(Source(dict(source.kinds), {k: v for k, v in source.forms.items() if v}, source.examples))


@dataclass
class Read:
    """An example as the computer's word splitter reads it."""

    text: str
    tokens: list[Token]


def _resolver(source: Source):  # noqa: ANN202
    """dictionary/lookup.py's lemma_resolver, from the dictionary's file: for languages whose model guesses lemmas badly."""
    heads = {w.lower() for w in source.kinds}
    forms: dict[str, str] = {}
    for word, lemmas in source.forms.items():
        if usable := [x for x in lemmas if not HANJA.search(x)]:
            forms.setdefault(word.lower(), usable[0].lower())

    def resolve(_lang: str, surface: str, lemma: str, others: tuple[str, ...] = (), guesses: frozenset[str] = frozenset()) -> str | None:
        if lemma.lower() in heads:
            return None
        for candidate in dict.fromkeys([surface, *(o.lower() for o in others)]):
            if candidate not in guesses and candidate in forms:
                return forms[candidate]
            if candidate in heads and candidate != surface:
                return candidate
        return None

    return resolve


def read_examples(code: str, source: Source) -> list[Read]:
    from app import languages

    previous = list(languages._resolver)
    if code not in SEGMENTED:
        languages.set_lemma_resolver(_resolver(source))
    try:
        pack = languages.get_pack(code)
        out = []
        for i in range(0, len(source.examples), BATCH):  # several at once: the models read them far faster
            batch = source.examples[i : i + BATCH]
            tokens = iter(languages._repair(code, pack.analyze("\n".join(batch))[0]))
            token = next(tokens, None)
            start = 0
            for example in batch:
                own = []
                while token is not None and token.start < start + len(example):
                    own.append(replace(token, start=token.start - start, end=token.end - start))
                    token = next(tokens, None)
                out.append(Read(example, own))
                start += len(example) + 1
        return out
    finally:
        languages.set_lemma_resolver(previous[0] if previous else None)


def _kind(token: Token, source: Source) -> str:
    if token.pos != "X" or not token.learnable:
        return KINDS.get(token.pos, "F") if token.pos != "X" else "F"
    kinds = source.kinds.get(token.lemma, [])  # a splitter without a model: what the dictionary says of the word
    return next((k for k in kinds if k not in "FP"), "P" if "P" in kinds else "N")


def _votes(code: str, read: list[Read], source: Source) -> dict[str, Counter[tuple[str, str]]]:
    """How the computer's own splitter reads each word of the examples: (lemma, kind) → times."""
    votes: dict[str, Counter[tuple[str, str]]] = defaultdict(Counter)
    for example in read:
        first = True
        for t in example.tokens:
            if not t.is_word or not t.lemma:
                continue
            kind = _kind(t, source)
            # in German a capital says "noun", except at the start of the sentence
            word = t.text if code == "de" and not (first and kind not in "NP") else t.text.lower()
            votes[_bare(code, word)][(t.lemma, kind)] += 1
            first = False
    if code != "de":  # a name is told by its capital: "Estado" says nothing of "estado"
        for word, readings in votes.items():
            if any(kind != "P" for _l, kind in readings):
                votes[word] = Counter({k: n for k, n in readings.items() if k[1] != "P"})
    return votes


def _bare(code: str, word: str) -> str:
    from app.languages.script_pack import strip_marks

    return strip_marks(code, word)


def _choose(word: str, code: str, source: Source, votes: Counter[tuple[str, str]] | None, listed: dict[str, str]) -> tuple[str, str] | None:
    """The word this one is a form of, and its kind; None if nothing is known of it."""
    votes = votes or Counter()
    cased = code == "de"  # in German "gehen" and "das Gehen" are two words
    other = listed.get(word.lower(), word)
    own = [w for w in dict.fromkeys((word, other)) if w in source.kinds]
    of = source.forms.get(word) or source.forms.get(other, [])
    if code == "ko":  # 길을 is 길 with its particle before it's a rare form of 긷다
        from app.languages.ko import _nouns

        of = [*(w for w in _nouns(word) if w in source.kinds), *of]
    allowed = list(dict.fromkeys((*own, *of)))
    if cased:
        same = [w for w in allowed if w[:1].isupper() == word[:1].isupper()]
        allowed = same or allowed
    by_name = {**{w.lower(): w for w in reversed(allowed)}, **{w: w for w in allowed}}

    total = sum(votes.values())
    if code in GAPS and total >= 2:
        (lemma, kind), n = votes.most_common(1)[0]
        same = sum(m for (w, _k), m in votes.items() if w == lemma)
        kinds = source.kinds.get(lemma, [])
        alike = lemma[:1].lower() == word[:1].lower() or total >= 20  # ha → avere, but only on good evidence
        if same >= 0.6 * total and alike and (kind in kinds or kind == "F" and kinds):
            return lemma, kind
    readings: Counter[tuple[str, str]] = Counter()
    for (lemma, kind), n in votes.items():
        if found := by_name.get(lemma) or by_name.get(lemma.lower()):
            readings[(found, kind)] += n
    if total and sum(readings.values()) >= MIN_SHARE * total:
        words: Counter[str] = Counter()
        for (lemma, _kind), n in readings.items():
            words[lemma] += n
        lemma = words.most_common(1)[0][0]
        return lemma, max((n, kind) for (w, kind), n in readings.items() if w == lemma)[1]
    if not allowed:  # not in the dictionary: only what the splitter says and the dictionary has
        for (lemma, kind), _n in votes.most_common():
            known = lemma if lemma in source.kinds else listed.get(lemma.lower())
            if known in source.kinds or lemma.lower() == word.lower():
                return (known if known in source.kinds else word), kind
        return None
    # never seen in an example, or read there as a word that doesn't exist: the commonest of what it could be
    best = min(allowed, key=lambda w: (rank_of(code, w) or 10**6, w != word))
    kinds = source.kinds.get(best) or source.kinds.get(listed.get(best.lower(), ""), [])
    said = Counter[str]()
    for (_lemma, kind), n in votes.items():
        if kind in kinds:
            said[kind] += n
    if said:
        return best, said.most_common(1)[0][0]
    return best, next((k for k in kinds if k != "P"), kinds[0] if kinds else "N")


README = """# Word forms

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
"""


def write(root: Path, code: str, dictionary: Path) -> Path:
    source = read_dictionary(dictionary)
    source.examples = source.examples[:MAX_EXAMPLES]
    folder = root / "frontend" / "public" / "forms"
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "README.md").write_text(README, encoding="utf-8", newline="\n")
    path = folder / f"{code}.txt"
    path.write_text(table(code, source, read_examples(code, source)), encoding="utf-8", newline="\n")
    return path


def table(code: str, source: Source, read: list[Read]) -> str:
    if code in SEGMENTED:
        return _segmented(code, read)
    nouns_capital = code == "de"
    votes = _votes(code, read, source)
    if code in SCRIPTS:  # these are read word by word, whatever stands around them: the common ones are read directly
        alone = _votes(code, read_examples(code, Source(source.kinds, source.forms, list(top_words(code)))), source)
        votes = {**alone, **votes}
    # how the dictionary writes each word, by its lower-case form (its own meaning before being a form of something)
    listed: dict[str, str] = {}
    for word in (*source.kinds, *source.forms):
        listed.setdefault(word.lower(), word)

    wanted: dict[str, None] = {}
    cased: dict[str, list[str]] = defaultdict(list)
    if nouns_capital:
        for word in (*source.kinds, *source.forms, *votes):
            if word not in cased[key(word)]:
                cased[key(word)].append(word)  # (the frequency list writes ß as ss)
    for word in top_words(code):
        if any(ch.isalpha() for ch in word):
            for written in (cased.get(word) or [word]) if nouns_capital else [word]:
                if written[1:] == written[1:].lower():
                    wanted.setdefault(written)
    if code in ("ko", *SCRIPTS):  # words written together with their particles aren't in the frequency list
        wanted.update(dict.fromkeys(votes))
        wanted.update(dict.fromkeys(w for w in source.kinds if " " not in w and (rank_of(code, w) or code == "ko" and w.endswith("다"))))
    for word, lemmas in source.forms.items():  # rarer forms of common words
        if " " not in word and any((rank_of(code, lemma) or 10**6) <= COMMON for lemma in lemmas):
            wanted.setdefault(word if nouns_capital else word.lower())

    words: dict[tuple[str, str], list[str]] = defaultdict(list)
    for word in wanted:
        chosen = _choose(word, code, source, votes.get(word), listed)
        if chosen is None:
            continue
        lemma, kind = chosen
        words[(lemma if nouns_capital or kind == "P" else lemma.lower(), kind)].append(word)
    lines = []
    for (lemma, kind), forms in sorted(words.items(), key=lambda kv: (rank_of(code, kv[0][0]) or 10**6, kv[0])):
        itself = lemma in forms or lemma.lower() in forms and not nouns_capital
        others = sorted(f for f in forms if f != lemma and (nouns_capital or f != lemma.lower()))
        lines.append("\t".join([kind if itself else kind.lower(), lemma, *others]))
    return "\n".join(lines) + "\n"


# ------------------------------------------------------------------ Japanese and Chinese

CLASSES = ("N", "V", "A", "D", "I", "F", "P", "U", "W", "T", "S")  # U W T S: Japanese pieces that join the word before
MAX_READINGS = 3  # of one written piece ("で" as a particle or as part of a verb)
FROM_LIST = 3_000_000  # how many words of text the frequency list counts for, beside the examples


def _pieces(code: str, example: Read) -> list[tuple[str, str, str, str, str]]:
    """The example's smallest pieces: (as written, kind, lemma, dictionary spelling, reading)."""
    from app.languages import get_pack, ja

    if code == "zh":
        return [(t.text, KINDS.get(t.pos, "F") if t.is_word else "", t.lemma, "", t.reading) for t in example.tokens]
    out = []
    for word in get_pack("ja").tagger(example.text):
        f = word.feature
        pos1, pos2 = f.pos1 or "", f.pos2 or ""
        kind = KINDS.get(ja.POS_MAP.get(pos1, "X"), "F")
        if not (ja.JAPANESE_CHAR.search(word.surface) or word.surface.isalpha()):
            kind = ""
        elif pos1 == "助動詞":
            kind = "U"
        elif pos1 == "動詞" and pos2 == "非自立可能":
            kind = "W"
        elif pos1 == "助詞" and pos2 == "接続助詞" and word.surface in {"て", "で"}:
            kind = "T"
        elif pos1 == "接尾辞":
            kind = "S"
        elif pos1 == "名詞":
            kind = {"固有名詞": "P", "数詞": "F"}.get(pos2, "N")
        base = f.orthBase or word.surface
        out.append((word.surface, kind, ja._clean_lemma(f.lemma or base), base, ja.to_hiragana(f.lForm or f.kana or "")))
    return out


def _segmented(code: str, read: list[Read]) -> str:
    """For splitting text without spaces: each written piece with its readings and how likely each is, and how likely
    each kind of word is to follow another. The phone takes the likeliest way through (words.ts), as the computer's
    splitters do with far bigger dictionaries."""
    from wordfreq import get_frequency_dict

    frequency = get_frequency_dict(code)

    readings: dict[str, Counter[tuple[str, str, str, str]]] = defaultdict(Counter)
    follows: Counter[tuple[str, str]] = Counter()
    for example in read:
        before = ""
        for surface, *reading in _pieces(code, example):
            kind = reading[0]
            follows[(before, kind)] += 1
            before = kind
            if kind:
                readings[surface][tuple(reading)] += 1
    from app.languages import get_pack

    for word in top_words(code):  # common words the examples lack, read on their own
        if word not in readings and any(ch.isalpha() for ch in word) and not word.isascii():
            alone = _pieces(code, Read(word, get_pack(code).analyze(word)[0] if code == "zh" else []))
            if len(alone) == 1 and alone[0][1]:
                readings[word][tuple(alone[0][1:])] += 1
    counts = {}
    for surface, found in readings.items():
        counts[surface] = sum(found.values()) + FROM_LIST * frequency.get(surface, 0)
    kinds = ("", *CLASSES)
    lines = []
    for a in kinds:
        row = sum(follows[(a, b)] for b in kinds) + len(kinds)
        lines.append("\t".join(["#", a, *(str(round(-10 * math.log((follows[(a, b)] + 1) / row))) for b in kinds)]))
    each = Counter()
    for surface, found in readings.items():
        for (kind, *_), n in found.items():
            each[kind] += counts[surface] * n / sum(found.values())
    for surface in sorted(readings, key=lambda w: (-counts[w], w)):
        found = readings[surface]
        for (kind, lemma, base, reading), n in found.most_common(MAX_READINGS):
            share = n / sum(found.values())
            if share < 0.03:
                continue
            cost = round(-10 * math.log(counts[surface] * share / max(each[kind], 1)))  # of this word among its kind
            lines.append("\t".join([surface, kind, str(cost), "" if lemma == surface else lemma, "" if base in ("", surface) else base, reading]).rstrip("\t"))
    return "\n".join(lines) + "\n"
