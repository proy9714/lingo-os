"""Korean dictionary forms from what spaCy's Korean model gives, and from the word as written when it gives nothing.

spaCy's small Korean model splits most words into morphemes (먹+었+습니다, 밥+을), but often leaves a word whole
(갔어요, 공부했어요, 공원에) or tags a verb as a noun (산책하+러). So each word gets a best guess for its lemma and an
ordered list of other likely dictionary forms; with a dictionary installed, the first of those it knows as a word wins
(`dictionary_lemmas` in the catalogue). Without one the best guess stands.

Predicates (verbs and adjectives) are found from the model's detailed tags (pv*, pa*, px, and 하/되 suffixes after a
noun), which are right more often than its parts of speech.
"""

from __future__ import annotations

import re

HANGUL = re.compile(r"[가-힣]")
SYLLABLE_BASE, SYLLABLE_LAST = 0xAC00, 0xD7A3

# Final consonants (batchim) by index
T_NONE, T_N, T_L, T_B, T_SS = 0, 4, 8, 17, 20
# Vowels by index
V_A, V_AE, V_YEO, V_O, V_WA, V_WAE, V_OE, V_U, V_WO, V_I = 0, 1, 6, 8, 9, 10, 11, 13, 14, 20
L_H = 18  # ㅎ

# Particles that follow a noun, longest first
PARTICLES = tuple(sorted({
    "이", "가", "은", "는", "을", "를", "의", "에", "에서", "에게", "께", "께서", "한테", "한테서", "로", "으로", "와",
    "과", "랑", "이랑", "하고", "도", "만", "까지", "부터", "처럼", "보다", "마다", "밖에", "조차", "이나", "나", "요",
    "이에요", "예요", "이다", "입니다", "에는", "에서는", "으로는", "로는", "에도", "에서도", "들", "들이", "들은",
    "들을", "들의", "들에게", "들도",
}, key=lambda e: (-len(e), e)))

# Endings that follow a verb or adjective stem, longest first
ENDINGS = tuple(sorted({
    "습니다", "습니까", "니다", "니까", "어요", "아요", "여요", "에요", "세요", "으세요", "어서", "아서",
    "면서", "으면서", "으면", "면", "는데", "은데", "ㄴ데", "으니까", "지만", "고", "게", "지", "어", "아", "다", "요",
    "러", "으러", "려고", "으려고", "기로", "기", "는", "은", "을", "던", "도록", "자", "죠", "지요", "네요", "군요",
    "거나", "든지", "잖아요", "어도", "아도", "겠다", "겠어요", "겠습니다", "는다", "ㄴ다", "어야", "아야", "다가",
}, key=lambda e: (-len(e), e)))


def _parts(ch: str) -> tuple[int, int, int] | None:
    code = ord(ch)
    if not SYLLABLE_BASE <= code <= SYLLABLE_LAST:
        return None
    index = code - SYLLABLE_BASE
    return index // 588, (index % 588) // 28, index % 28


def _join(lead: int, vowel: int, tail: int) -> str:
    return chr(SYLLABLE_BASE + lead * 588 + vowel * 28 + tail)


def _uncontract(stem: str) -> list[str]:
    """The stem before a past tense or a contracted 아/어 ending: 갔→가, 왔→오, 했→하, 마셨→마시, 됐→되, 좋았→좋."""
    if not stem:
        return []
    out: list[str] = []
    last = stem[-1]
    if last in "았었였" and len(stem) > 1:
        out.append(stem[:-1])
        last_stem = stem[:-1]
        if last == "였" and last_stem.endswith("하"):
            return out
    parts = _parts(last)
    if parts is None:
        return out
    lead, vowel, tail = parts
    if tail not in (T_NONE, T_SS):
        return out
    mapped = {V_WA: V_O, V_WO: V_U, V_YEO: V_I, V_WAE: V_OE}.get(vowel)
    if vowel == V_AE and lead == L_H:  # 했, 해 → 하
        mapped = V_A
    if mapped is not None:
        out.append(stem[:-1] + _join(lead, mapped, T_NONE))
    if tail == T_SS:  # 갔 → 가, 냈 → 내
        out.append(stem[:-1] + _join(lead, vowel, T_NONE))
    return out


def _stems(word: str) -> list[str]:
    """Possible verb or adjective stems of a word as written, most likely first."""
    bases: list[str] = []
    for ending in ENDINGS:
        if word.endswith(ending) and len(word) > len(ending):
            bases.append(word[: -len(ending)])
    # 합니다 → 하, 갑니다 → 가: the ㅂ of ㅂ니다 sits on the stem's last syllable
    for ending in ("니다", "니까"):
        if word.endswith(ending) and len(word) > len(ending) and not word.endswith("습" + ending):
            parts = _parts(word[-len(ending) - 1])
            if parts and parts[2] == T_B:
                bases.insert(0, word[: -len(ending) - 1] + _join(parts[0], parts[1], T_NONE))
    # 한, 갈 (before a noun): ㄴ or ㄹ on the stem's last syllable
    parts = _parts(word[-1]) if word else None
    if parts and parts[2] in (T_N, T_L) and len(word) >= 1:
        bases.append(word[:-1] + _join(parts[0], parts[1], T_NONE))
    stems: list[str] = []
    for base in bases:
        for stem in (*_uncontract(base), base):
            if stem.endswith("겠") and len(stem) > 1:  # future: 가겠 → 가
                stems.append(stem[:-1])
            if stem.endswith("시") and len(stem) > 1:  # honorific: 하시 → 하
                stems.append(stem)
                stems.append(stem[:-1])
                continue
            stems.append(stem)
    return [s for s in dict.fromkeys(stems) if s and HANGUL.search(s[-1])]


def _nouns(word: str) -> list[str]:
    """The word without the particles after it: 공원에 → 공원, 사람들이 → 사람."""
    out: list[str] = []
    for particle in PARTICLES:
        if word.endswith(particle) and len(word) > len(particle):
            out.append(word[: -len(particle)])
    for noun in list(out):
        if noun.endswith("들") and len(noun) > 1:
            out.append(noun[:-1])
    return list(dict.fromkeys(out))


def is_predicate(tags: list[str], pos: str) -> bool:
    if tags and tags[0].startswith("p"):  # pvg, pvd, paa, pad, px
        return True
    if any(t in ("xsv", "xsa", "xsm") for t in tags):  # 공부+하, 행복+하
        return True
    return pos in ("VERB", "ADJ", "AUX") and not any(t == "jp" for t in tags)


def lemma_and_forms(text: str, lemma: str, tag: str, pos: str) -> tuple[str, tuple[str, ...]]:
    """(best guess, other likely dictionary forms in order) for one word."""
    parts = [p for p in (lemma or text).split("+") if p]
    tags = [t for t in (tag or "").split("+") if t]
    split = len(parts) > 1 and len(parts) == len(tags)
    candidates: list[str] = []

    if is_predicate(tags, pos):
        if split:
            stem_end = 1
            for i, t in enumerate(tags):
                if t in ("xsv", "xsa", "xsm"):  # the noun and its 하/되
                    stem_end = i + 1
            stem = "".join(parts[:stem_end])
            candidates += [s + "다" for s in (*_uncontract(stem), stem)]
        candidates += [s + "다" for s in _stems(text)]
        candidates += _nouns(text)
    else:
        if split and tags[0].startswith("n"):
            candidates.append(parts[0])  # 밥+을 → 밥, 학생+이+었+다 → 학생
        candidates += _nouns(text)
        # a verb the model took for a noun (산책하+러): its dictionary form, then the noun before 하
        for stem in _stems(text):
            candidates.append(stem + "다")
            if stem.endswith("하") and len(stem) > 1:
                candidates.append(stem[:-1])

    candidates = [c for c in dict.fromkeys(candidates) if c != text and HANGUL.search(c)]
    if split or is_predicate(tags, pos):
        best = candidates[0] if candidates else text
    else:
        best = text  # a word the model left whole: only the dictionary can tell 아이 (child) from 공원에 (공원 + 에)
    others = tuple(c for c in candidates if c != best)
    return best, others
