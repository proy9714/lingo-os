"""The vocabulary test's words, meanings and made-up words (docs/LEVEL_LAB.md).

A test word has to say something about how much of the language you've learned, so its difficulty must be its
frequency rank. These are left out, because you can understand them without having learned them, or they can't be
asked fairly:
  cognates      words you can read from English: Hygiene, intuitiv, diplomatisch, Deportation (and, in Japanese,
                katakana loanwords)
  compounds     German compounds whose parts are both much more common than the whole: Klimawandel, Bundesstaat
  names         people, places, brands: Motorola
  derived       entries that only point to another word ("agent noun of drehen")
  rare senses   entries the dictionary marks rare, dated or archaic
  other kinds   anything that isn't a noun, verb, adjective or adverb

Each word's meaning is cleaned up for a quiz: the everyday senses before the specialised ones ("page; side" for Seite,
not "geommath side (a bounding straight edge…)"), no explanations in brackets. The wrong options are words of the same
kind (all nouns, all verbs …) from about the same frequency, and one of them, when there is one, looks like the test
word (Leistung for Leitung): only knowing the word tells them apart.
"""

from __future__ import annotations

import difflib
import random
import re
import unicodedata
from collections import Counter, defaultdict
from dataclasses import dataclass
from functools import lru_cache

from sqlalchemy import Connection

from app.dictionary.lookup import _lookup_terms, _variants, lookup, split_compound
from app.languages.frequency import LIST_SIZE, rank_of, top_words, word_at
from app.languages.registry import get as language_spec

KANJI = re.compile(r"[㐀-鿿]")
JAPANESE = re.compile(r"[぀-ヿ㐀-鿿]")
KATAKANA_WORD = re.compile(r"^[゠-ヿー・]+$")
HAN_WORD = re.compile(r"^[㐀-鿿]+$")
HANGUL_WORD = re.compile(r"^[가-힣]+$")
PAREN = re.compile(r"\s*[(（][^)）]*[)）]")
FLAGS = re.compile(r"[\U0001F1E6-\U0001F1FF]+")


def _script(lang: str) -> str:
    spec = language_spec(lang)
    return spec.script if spec else "latin"


POS_CLASSES = {"n": "n", "noun": "n", "v": "v", "verb": "v", "adj": "adj", "adjective": "adj", "adv": "adv", "adverb": "adv"}
REJECT = {
    "name", "prop-n", "proper", "pron", "prep", "conj", "art", "det", "num", "particle", "intj", "phrase", "prefix",
    "suffix", "abbrev", "abbr", "contraction", "character", "symbol", "postp", "proverb", "punct", "affix", "initialism",
}
RARE = {"rare", "archaic", "obsolete", "dated", "obs", "historical"}
JA_ACCEPT = (("adverb", "adv"), ("adjective", "adj"), ("noun", "n"), ("dan", "v"), ("verb", "v"))  # adverb before verb
JA_REJECT = ("particle", "auxiliary", "conjunction", "pronoun", "counter", "prefix", "suffix")

# Labels the dictionary sometimes puts before a sense (subject areas, register): a sense that has one is specialised.
TAGS = {
    "fig", "figuratively", "rare", "dated", "obsolete", "archaic", "colloquial", "colloq", "informal", "formal", "slang",
    "vulgar", "derogatory", "pejorative", "euphemistic", "poetic", "literary", "humorous", "regional", "eng", "comp",
    "math", "geom", "geommath", "biol", "chem", "phys", "med", "law", "mil", "mus", "bot", "zool", "anat", "ling",
    "gram", "grammar", "hist", "relig", "tech", "econ", "fin", "naut", "nautical", "aviat", "rail", "elec", "astron",
    "geol", "geog", "philos", "psych", "cook", "sci", "sports", "computing", "dialectal", "transitive", "intransitive",
    "reflexive", "impersonal", "uncountable", "countable", "chiefly", "especially", "usually", "often", "vt", "vi",
    "inf", "arch", "col", "coll", "pej", "derog", "lit", "poet", "hum", "reg", "dial", "austria", "switzerland",
    "physics", "chemistry", "biology", "medicine", "mathematics", "military", "botany", "zoology", "anatomy", "music",
    "linguistics", "religion", "economics", "finance", "electronics", "education", "edu", "dialect", "sport", "games",
}
DROP_TAGS = {"arch", "archaic", "obsolete", "obs", "dated", "rare", "historical", "vulgar", "derogatory", "pej", "derog"}
NOT_A_MEANING = ("for emphasis", "used ", "used to", "expressing ", "indicating ", "denotes ", "see ")
POINTERS = (
    "agent noun of", "plural of", "form of", "inflection of", "diminutive of", "feminine of", "female equivalent of",
    "alternative form of", "alternative spelling of", "abbreviation of", "short for", "superlative", "comparative of",
    "past participle of", "present participle of", "nominalization of", "gerund of", "verbal noun of", "misspelling of",
    "synonym of", "obsolete", "archaic", "clipping of", "initialism of", "acronym of", "contraction of",
)
GLOSS_CHARS = 44  # a quiz option stays one line


@dataclass(frozen=True)
class Candidate:
    rank: int
    word: str  # as shown, e.g. 'Miete' (the dictionary's spelling)
    reading: str
    gloss: str  # cleaned for a quiz: 'page; side'
    pos: str  # n, v, adj or adv


_ELIGIBLE: dict[tuple[str, str], Candidate | None] = {}
_WHY: dict[tuple[str, str], str] = {}


# ------------------------------------------------------------------ meanings


@lru_cache(maxsize=None)
def _english(token: str) -> float:
    from wordfreq import zipf_frequency  # half a second to import: only when a test is built

    return zipf_frequency(token, "en")


def _strip_tags(sense: str) -> tuple[str, int]:
    """The sense without the labels in front of it, and its tier: 0 everyday ('page'), 1 specialised ('eng line' →
    'line', 'geommath side' → 'side', figurative), 2 not worth asking (archaic, rare, vulgar …)."""
    sense = "".join(c for c in FLAGS.sub("", sense) if unicodedata.category(c) != "So").strip()
    tier = 0
    while True:
        head, _, rest = sense.partition(" ")
        bare = head.rstrip(".:,").lower()
        if rest and bare.isalpha() and head[:1].islower() and (bare in TAGS or _english(bare) < 2.0):
            sense = rest.strip()
            tier = max(tier, 2 if bare in DROP_TAGS else 1)
            continue
        return sense, tier


def _synonyms(part: str) -> list[str]:
    pieces = part.split(",")
    if any(p.strip().lower().startswith(("and ", "or ", "etc")) for p in pieces[1:]):
        pieces = [part]  # "a cocktail of prosecco, elderflower syrup, mint, and soda" is a description, not synonyms
    out = []
    for word in pieces:
        word = re.sub(r"^(?:a|an|the)\s+", "", word.replace("(", "").replace(")", "").strip(" .:"), flags=re.I)
        if (2 <= len(word) <= 30 and not word.lower().startswith(POINTERS + NOT_A_MEANING) and word[:1] not in "/-"
                and not re.match(r"^(?:of|from|in) [A-Z]", word)):  # "of Wuppertal": a place's adjective
            out.append(word)
    return out


def quiz_gloss(glosses: list[str], limit: int = GLOSS_CHARS) -> str:
    """The meaning as a quiz option: everyday senses first, synonyms of the first sense, the first word of the next
    ones, no explanations in brackets. '' when nothing usable is left."""
    plain: list[list[str]] = []
    special: list[list[str]] = []
    for raw in glosses:
        if raw.lower().lstrip().startswith(POINTERS):
            continue
        for part in PAREN.sub("", raw).replace("…", "").split(";"):
            part, tier = _strip_tags(part.strip(" ;,."))
            words = _synonyms(part) if tier < 2 else []
            if words:
                (special if tier else plain).append(words)
    # the more everyday of the first two senses first (Seite: "side; page"; vorsichtig: "careful", not "deliberate")
    if len(plain) >= 2 and _english(plain[1][0].lower().removeprefix("to ")) > _english(plain[0][0].lower().removeprefix("to ")) + 0.3:
        plain[0], plain[1] = plain[1], plain[0]
    # specialised senses only when there aren't two everyday ones; later senses only when short
    senses = plain + (special if len(plain) < 2 else [])
    senses = senses[:1] + [s for s in senses[1:] if len(s[0]) <= 18]
    if not senses:
        return ""
    def norm(word: str) -> str:
        return word.lower().removeprefix("to ").strip()

    first = list(dict.fromkeys(senses[0][:3]))
    first = [w for n, w in enumerate(first) if norm(w) not in {norm(x) for x in first[:n]}]
    out = ", ".join(first)
    while len(out) > limit and "," in out:
        out = out.rsplit(",", 1)[0]
    seen = {norm(w) for w in first}
    taken = 1
    for sense in senses[1:]:
        if taken >= 3:
            break
        word = sense[0]
        if norm(word) in seen or len(out) + 2 + len(word) > limit:
            continue
        out += "; " + word
        seen.add(norm(word))
        taken += 1
    return out[:limit].rstrip(" ,;")


def _content_words(gloss: str) -> set[str]:
    return {w for w in re.findall(r"[a-z]{4,}", gloss.lower()) if w not in {"something", "someone", "somebody", "that", "with", "from", "into", "which"}}


# ------------------------------------------------------------------ what can't be asked fairly

CYRILLIC = dict(zip("абвгдеёжзийклмнопрстуфхцчшщъыьэюя",
                    ["a", "b", "v", "g", "d", "e", "e", "zh", "z", "i", "i", "k", "l", "m", "n", "o", "p", "r", "s", "t",
                     "u", "f", "kh", "ts", "ch", "sh", "shch", "", "y", "", "e", "iu", "ia"]))


def _skeleton(word: str) -> str:
    """A spelling to compare across languages: no accents, c for k and z, f for ph, t for th, i for y."""
    word = word.lower().replace("ß", "ss")
    word = "".join(CYRILLIC.get(ch, ch) for ch in word)
    word = "".join(c for c in unicodedata.normalize("NFD", word) if unicodedata.category(c) != "Mn")
    word = word.replace("ph", "f").replace("th", "t").replace("qu", "cu")
    word = word.translate(str.maketrans({"k": "c", "z": "c", "y": "i", "w": "v"}))
    return re.sub(r"[^a-z]", "", word)


def is_cognate(lang: str, word: str, glosses: list[str]) -> bool:
    """Readable from English: the word looks like one of the English words of its meaning (Hygiene / hygiene,
    stabil / stable, diplomatisch / diplomatic, компьютер / computer); in Japanese, a katakana loanword."""
    if lang == "ja":
        return bool(KATAKANA_WORD.match(word))
    if _script(lang) not in {"latin", "cyrillic"}:
        return False  # no reliable way to compare these with English spellings here
    mine = _skeleton(word)
    if len(mine) < 3:
        return False
    for gloss in glosses:
        if gloss.lower().lstrip().startswith(POINTERS):
            continue  # "plural of Freiheit" names the word itself, not its English meaning
        for token in re.findall(r"[A-Za-z]{3,}", PAREN.sub("", gloss)):
            theirs = _skeleton(token)
            if len(theirs) < 3 or _english(token.lower()) < 2.5:
                continue  # only real English words can make a word readable from English
            if mine == theirs:
                return True
            shortest = min(len(mine), len(theirs))
            prefix = len(_common_prefix(mine, theirs))
            if prefix >= 5 or (shortest >= 4 and prefix >= 0.75 * shortest):
                return True
            if shortest >= 4 and difflib.SequenceMatcher(None, mine, theirs).ratio() >= 0.78:
                return True
    return False


def _common_prefix(a: str, b: str) -> str:
    n = 0
    while n < min(len(a), len(b)) and a[n] == b[n]:
        n += 1
    return a[:n]


def is_transparent_compound(dict_conn: Connection, lang: str, word: str, rank: int) -> bool:
    """A German compound whose parts are each at least twice as common as the whole (Klimawandel, Bundesstaat): you
    can understand it from its parts, so its own rank says little about you."""
    parts = split_compound(dict_conn, lang, word[:1].upper() + word[1:] if lang == "de" else word)
    if not parts or len(parts) < 2:
        return False
    for part in parts:
        part_rank = rank_of(lang, part)
        if part_rank is None or part_rank * 2 > rank:
            return False
    return True


def _pos_class(lang: str, tags: list[str]) -> str | None:
    lowered = [t.lower() for t in tags]
    if any(t in RARE for t in lowered):
        return None
    if lang == "ja":
        if any(bad in t for t in lowered for bad in JA_REJECT):
            return None
        for t in lowered:
            for key, cls in JA_ACCEPT:
                if key in t:
                    return cls
        return None
    if any(t in REJECT for t in lowered):
        return None
    for t in lowered:
        if t in POS_CLASSES:
            return POS_CLASSES[t]
    return None


ACCENT_DROPPED = {"es", "pt", "fr", "it", "ro"}  # where informal writing often leaves accents out


def _fold(word: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", word.lower()) if unicodedata.category(c) != "Mn")


@lru_cache(maxsize=None)
def _folded_ranks(lang: str) -> dict[str, int]:
    out: dict[str, int] = {}
    for index, word in enumerate(top_words(lang)):
        out.setdefault(_fold(word), index + 1)
    return out


def _spelled_like_commoner(lang: str, word: str, rank: int) -> bool:
    """'tenia' is mostly 'tenía' written without its accent: its rank isn't its own."""
    if lang not in ACCENT_DROPPED:
        return False
    best = _folded_ranks(lang).get(_fold(word))
    return best is not None and best * 2 < rank


def _form_of_commoner(lang: str, word: str, rank: int, inflections: list[dict]) -> bool:
    """'alta' is mostly a form of 'alto', 'clases' of 'clase': the word is met as that one, not as its own entry."""
    for inflection in inflections:
        original = inflection.get("lemma") or ""
        if lang == "de" and word[:1].islower() and original[:1].isupper():
            continue  # 'reisen' is a verb, not the plural of 'Reise': German capitalises nouns
        lemma = original.lower()
        if lemma and lemma != word.lower():
            lemma_rank = rank_of(lang, lemma)
            if lemma_rank is not None and lemma_rank <= rank:
                return True
    return False


GERMAN_ENDINGS = ("en", "em", "er", "es", "e")


def _inflected_adjective(dict_conn: Connection, lang: str, word: str, rank: int) -> bool:
    """'grünen' is mostly 'grün' with an ending (die grünen Blätter), whatever verb the dictionary also lists for it;
    German dictionaries don't list adjective endings as forms, so this checks them here."""
    if lang != "de" or not word[:1].islower():
        return False  # nouns are capitalised
    for ending in GERMAN_ENDINGS:
        stem = word[: -len(ending)]
        if not word.endswith(ending) or len(stem) < 3:
            continue
        stem_rank = rank_of(lang, stem)
        if stem_rank is None or stem_rank > rank * 3:  # grün is rarer than grünen (die Grünen), but not by much
            continue
        found = _lookup_terms(dict_conn, lang, [stem], "", 3)["entries"]
        if any(e["term"] == stem and _pos_class(lang, e["pos"]) == "adj" for e in found):
            return True
    return False


def _shape_ok(lang: str, word: str) -> bool:
    script = _script(lang)
    if lang == "ja":
        return bool(JAPANESE.search(word)) and (len(word) >= 2 or bool(KANJI.search(word)))
    if script == "han":
        return bool(HAN_WORD.match(word))
    if script == "hangul":
        return bool(HANGUL_WORD.match(word))
    return len(word) >= 3 and word.isalpha() and not any(c.isupper() for c in word[1:])


def eligible(dict_conn: Connection, lang: str, rank: int) -> Candidate | None:
    """The word at this rank as a test word, or None (why_not says why)."""
    word = word_at(lang, rank)
    key = (lang, word)
    if key in _ELIGIBLE:
        cached = _ELIGIBLE[key]
        return Candidate(rank, cached.word, cached.reading, cached.gloss, cached.pos) if cached else None
    result: Candidate | None = None
    why = "shape"
    if _shape_ok(lang, word) and _spelled_like_commoner(lang, word, rank):
        why = "spelling"
    elif _shape_ok(lang, word):
        why = "no entry"
        found = _lookup_terms(dict_conn, lang, _variants(lang, [word]), "", 6)
        entries = [e for e in found["entries"] if not e["via_inflection"] and e["term"].lower() == word.lower()]
        # a German infinitive with its own entry is that verb, even if it is also a rare subjunctive (führen ← fahren)
        own_verb = lang == "de" and word.endswith(("en", "rn", "ln")) and any(_pos_class(lang, e["pos"]) == "v" for e in entries)
        if (not own_verb and _form_of_commoner(lang, word, rank, found["inflections"])) or _inflected_adjective(dict_conn, lang, word, rank):
            why, entries = "form of a commoner word", []
        names = [e for e in entries if any(t.lower() in {"name", "prop-n", "proper"} for t in e["pos"])]
        entries = [e for e in entries if e not in names]  # Haus, Bauer, Mauer are surnames too: their own meanings count
        if names:  # ... but a name with a described thing beside it (Hugo, the cocktail) is mostly met as the name
            entries = [e for e in entries if e["glosses"] and len(PAREN.sub("", e["glosses"][0])) <= 25]
        if names and not entries:
            why = "name"
        elif any(is_cognate(lang, e["term"], e["glosses"]) for e in entries):
            why = "cognate"  # in any of its meanings: Patent / patent reads as English even where it means "clever"
        else:
            for entry in entries:
                pos = _pos_class(lang, entry["pos"])
                if pos is None:
                    why = "kind of word"
                    continue
                if entry["glosses"] and entry["glosses"][0].lower().lstrip().startswith(POINTERS):
                    why = "derived"
                    continue
                gloss = quiz_gloss(entry["glosses"])
                if len(gloss) < 2:
                    why = "no meaning"
                    continue
                if lang == "de" and is_transparent_compound(dict_conn, lang, entry["term"], rank):
                    why = "compound"
                    break
                result, why = Candidate(rank, entry["term"], entry["reading"], gloss, pos), ""
                break
    _ELIGIBLE[key] = result
    _WHY[key] = why
    return result


def why_not(lang: str, rank: int) -> str:
    """Why the word at this rank isn't a test word ('' if it is; call eligible first)."""
    return _WHY.get((lang, word_at(lang, rank)), "")


def candidate_near(dict_conn: Connection, lang: str, target: int, used: set[str], max_scan: int = 400,
                   pos: str | None = None) -> Candidate | None:
    target = max(1, min(int(target), LIST_SIZE))
    for offset in range(max_scan):
        for rank in ((target,) if offset == 0 else (target + offset, target - offset)):
            if not 1 <= rank <= LIST_SIZE:
                continue
            found = eligible(dict_conn, lang, rank)
            if found and found.word.lower() not in used and (pos is None or found.pos == pos):
                return found
    return None


# ------------------------------------------------------------------ wrong options


@lru_cache(maxsize=None)
def _by_length(lang: str) -> dict[int, list[tuple[str, int]]]:
    out: dict[int, list[tuple[str, int]]] = defaultdict(list)
    for index, word in enumerate(top_words(lang)):
        out[len(word)].append((word, index + 1))
    return dict(out)


def look_alikes(lang: str, word: str, rank: int, count: int = 6) -> list[int]:
    """Ranks of words spelled much like this one (Leitung → Leistung, vorsichtig → vorzeitig), from about the same
    frequency, that aren't just another form of it (no long shared beginning)."""
    lowered = word.lower()
    pool = [(w, r) for size in range(len(lowered) - 2, len(lowered) + 3) for w, r in _by_length(lang).get(size, [])
            if rank / 6 <= r <= rank * 6 and w != lowered]
    close = difflib.get_close_matches(lowered, [w for w, _ in pool], n=count * 3, cutoff=0.72)
    ranks = dict(pool)
    keep = min(5, max(3, len(lowered) - 3))
    return [ranks[w] for w in close if len(_common_prefix(w, lowered)) < keep][:count]


def _fits(gloss: str, taken: list[str]) -> bool:
    mine = _content_words(gloss)
    for other in taken:
        if gloss.lower()[:14] == other.lower()[:14] or mine & _content_words(other):
            return False
    return True


def distractors(dict_conn: Connection, lang: str, target: Candidate, used: set[str], rng: random.Random, n: int = 3) -> list[str]:
    """n wrong meanings: words of the same kind from about the same frequency, one of them spelled like the target when
    there is such a word. None shares a content word with the right meaning or with each other."""
    out: list[str] = []
    taken = set(used) | {target.word.lower()}
    for rank in look_alikes(lang, target.word, target.rank):
        found = eligible(dict_conn, lang, rank)
        if found and found.pos == target.pos and found.word.lower() not in taken and _fits(found.gloss, [target.gloss, *out]):
            out.append(found.gloss)
            taken.add(found.word.lower())
            break
    for _ in range(60):
        if len(out) >= n:
            break
        found = candidate_near(dict_conn, lang, int(target.rank * rng.uniform(0.5, 2.0)), taken, max_scan=80, pos=target.pos)
        if not found:
            continue
        taken.add(found.word.lower())
        if _fits(found.gloss, [target.gloss, *out]):
            out.append(found.gloss)
    return out


def pseudo_options(dict_conn: Connection, lang: str, fake: str, used: set[str], rng: random.Random, n: int = 4) -> list[str]:
    """Meanings to offer with a made-up word: real meanings of the kind the made-up word looks like."""
    if lang == "de":
        pos = "n" if fake[:1].isupper() else "v" if fake.endswith(("en", "ern", "eln")) else "adj"
    else:
        pos = rng.choice(["n", "n", "v", "adj"])
    out: list[str] = []
    taken = set(used)
    for _ in range(60):
        if len(out) >= n:
            break
        found = candidate_near(dict_conn, lang, rng.randint(1500, 9000), taken, max_scan=80, pos=pos)
        if found:
            taken.add(found.word.lower())
            if _fits(found.gloss, out):
                out.append(found.gloss)
    return out


# ------------------------------------------------------------------ pseudo-words


@lru_cache(maxsize=None)
def _trigrams(lang: str) -> dict[str, Counter]:
    model: dict[str, Counter] = defaultdict(Counter)
    shortest = 2 if _script(lang) == "hangul" else 4  # Korean counts syllables, not letters
    for word in top_words(lang)[:20_000]:
        if not word.isalpha() or len(word) < shortest:
            continue
        padded = f"^^{word}$"
        for i in range(len(padded) - 2):
            model[padded[i : i + 2]][padded[i + 2]] += 1
    return dict(model)


@lru_cache(maxsize=None)
def _kanji_pool(lang: str = "ja") -> tuple[str, ...]:
    """Common characters (kanji, hanzi) for two-character non-words."""
    pool: list[str] = []
    for word in top_words(lang)[:4000]:
        pool.extend(KANJI.findall(word))
    return tuple(dict.fromkeys(pool))


def _is_real(dict_conn: Connection, lang: str, word: str) -> bool:
    if rank_of(lang, word) is not None:
        return True
    from wordfreq import zipf_frequency  # half a second to import: only when a test is built

    if _script(lang) in {"latin", "cyrillic"} and zipf_frequency(word, lang) > 0:  # CJK needs a tokenizer here
        return True
    found = lookup(dict_conn, lang, [word], limit=1)
    if found["entries"] or found["inflections"]:
        return True
    # a German "word" made of two real ones (Hausbahn) is a compound you could understand, not a made-up word
    return lang == "de" and split_compound(dict_conn, lang, word[:1].upper() + word[1:]) is not None


def warm(lang: str) -> None:
    """Load the word lists a test needs (a few seconds, once per process), so the first words come at once."""
    from wordfreq import zipf_frequency

    zipf_frequency("the", "en")
    _english("house")
    top_words(lang)
    _folded_ranks(lang)
    _by_length(lang)
    if _script(lang) in {"japanese", "han"}:
        _kanji_pool(lang)
    else:
        _trigrams(lang)


def pseudo_word(dict_conn: Connection, lang: str, rng: random.Random) -> str | None:
    """A plausible-looking non-word: choosing a meaning for it shows how often you guess."""
    if _script(lang) in {"japanese", "han"}:
        pool = _kanji_pool(lang)
        for _ in range(300):
            word = rng.choice(pool) + rng.choice(pool)
            if word[0] != word[1] and not _is_real(dict_conn, lang, word):
                return word
        return None
    model = _trigrams(lang)
    for _ in range(400):
        state, word = "^^", ""
        while len(word) < 14:
            options = model.get(state)
            if not options:
                break
            letters, weights = zip(*options.items())
            nxt = rng.choices(letters, weights)[0]
            if nxt == "$":
                break
            word += nxt
            state = state[1] + nxt
        low, high = (2, 4) if _script(lang) == "hangul" else (5, 10)
        if low <= len(word) <= high and not _is_real(dict_conn, lang, word):
            return word.capitalize() if lang == "de" and rng.random() < 0.5 else word
    return None


# ------------------------------------------------------------------ every meaning, for marking a typed answer


def meanings(dict_conn: Connection, lang: str, word: str, reading: str = "") -> list[str]:
    """Every everyday and specialised meaning the dictionary gives this word, as short English pieces ('page',
    'side', 'to write'): a typed answer that matches one of them is right without asking the AI. Rare, archaic and
    vulgar senses are left out, so an answer that only fits one of those goes to the AI."""
    found = _lookup_terms(dict_conn, lang, _variants(lang, [word]), reading, 6)
    out: list[str] = []
    for entry in found["entries"]:
        if entry["via_inflection"] or entry["term"].lower() != word.lower():
            continue
        for raw in entry["glosses"]:
            if raw.lower().lstrip().startswith(POINTERS):
                continue
            for part in PAREN.sub("", raw).replace("…", "").split(";"):
                part, tier = _strip_tags(part.strip(" ;,."))
                if tier < 2:
                    out.extend(_synonyms(part))
    return list(dict.fromkeys(out))
