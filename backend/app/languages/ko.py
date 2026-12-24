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
T_NONE, T_G, T_N, T_D, T_L, T_B, T_S, T_SS, T_H = 0, 1, 4, 7, 8, 17, 19, 20, 27
# Vowels by index
V_A, V_AE, V_YA, V_EO, V_YEO, V_O, V_WA, V_WAE, V_OE, V_U, V_WO, V_EU, V_I = 0, 1, 2, 4, 6, 8, 9, 10, 11, 13, 14, 18, 20
L_R, L_NG, L_H = 5, 11, 18  # ㄹ ㅇ ㅎ

# Particles that follow a noun, and what 이다 (to be) becomes after one, longest first. Up to three stand in a row:
# 학교+에서+는, 친구+들+에게+는
PARTICLES = tuple(sorted({
    "이", "가", "은", "는", "을", "를", "의", "에", "에서", "에게", "에게서", "께", "께서", "한테", "한테서", "로", "으로", "와",
    "과", "랑", "이랑", "하고", "도", "만", "까지", "부터", "처럼", "보다", "마다", "밖에", "조차", "마저", "이나", "나", "요", "만큼",
    "대로", "뿐", "로서", "으로서", "로써", "으로써", "라도", "이라도", "이든", "든", "이든지", "든지", "이란", "란", "이며", "며", "들",
    "이에요", "예요", "이다", "입니다", "입니까", "이었어요", "였어요", "이었다", "였다", "이었습니다", "였습니다", "이고", "고", "인데", "인지",
    "인", "이지만", "지만", "이라고", "라고", "이라는", "라는", "이라서", "라서", "이면", "면", "이죠", "죠", "이네요", "네요", "일까요", "아", "야",
}, key=lambda e: (-len(e), e)))
PARTICLES_IN_A_ROW = 3

# Endings that follow a verb or adjective stem as it is, longest first: 먹+고, 가+는데
ENDINGS = tuple(sorted({
    "다", "고", "고요", "고서", "게", "게요", "지", "지요", "죠", "지만", "지만요", "지는", "지도", "기", "기는", "기도", "기가", "기로", "기에", "기를",
    "는", "는데", "는데요", "는지", "는지요", "는지도", "는다", "는다고", "는군요", "는구나", "는가", "는걸", "네", "네요", "니", "니까", "나요", "나", "느라", "느라고",
    "자", "자고", "자마자", "거나", "거든", "거든요", "든지", "든", "던", "던데", "던데요", "더라", "더라고요", "더라도", "더니", "도록", "다가", "다가도",
    "다고", "다는", "다면", "다니", "군", "군요", "구나", "잖아", "잖아요", "대", "대요", "답니다", "에요", "예요", "습니다", "습니까", "습니다만", "소",
}, key=lambda e: (-len(e), e)))
# ... those that put 으 after a consonant: 가+면, 먹+으면
EU_ENDINGS = tuple(sorted({
    "면", "면서", "면서도", "며", "니", "니까", "니까요", "러", "려고", "려고요", "려면", "려는", "려다가", "세요", "셔요", "십시오", "시", "므로", "나", "라고", "라는", "라면",
}, key=lambda e: (-len(e), e)))
# ... those that begin with a consonant of their own, which joins the stem's last syllable: 가+ㄴ데 → 간데, 먹+은데
N_ENDINGS = ("데요", "지요", "가요", "다고", "다는", "다면", "데", "지", "가", "다", "")
L_ENDINGS = ("게요", "까요", "래요", "지도", "수록", "텐데", "게", "까", "래", "지", "")
B_ENDINGS = ("니다만", "니다", "니까", "시다", "시오")
# ... those that follow the 아/어 form: 먹어+서, 가+요
A_ENDINGS = tuple(sorted({
    "", "요", "서", "서요", "서는", "서도", "도", "도요", "야", "야지", "야지요", "야죠", "야만", "라", "주세요", "주다", "줘요", "주었다", "보세요", "보다", "다가", "지다",
}, key=lambda e: (-len(e), e)))
# Everyday forms the rules would read as a short noun and its particle first
COMMON = {
    "아는": "알다", "사는": "살다", "여는": "열다", "우는": "울다", "노는": "놀다", "파는": "팔다", "가야": "가다", "와야": "오다", "봐야": "보다", "해야": "하다",
    "나아요": "낫다", "긴": "길다", "먼": "멀다", "삽니다": "살다", "압니다": "알다", "팝니다": "팔다", "놉니다": "놀다", "큰": "크다", "온": "오다", "간": "가다",
    "한": "하다", "할": "하다", "갈": "가다", "올": "오다", "볼": "보다", "될": "되다", "된": "되다", "본": "보다",
}
D_STEMS = ("들", "걸", "물", "깨달", "실", "일컬", "눋", "긷", "붇")  # ㄹ before a vowel here is a ㄷ: 들어 → 듣다, 걸어 → 걷다


def _parts(ch: str) -> tuple[int, int, int] | None:
    code = ord(ch)
    if not SYLLABLE_BASE <= code <= SYLLABLE_LAST:
        return None
    index = code - SYLLABLE_BASE
    return index // 588, (index % 588) // 28, index % 28


def _join(lead: int, vowel: int, tail: int) -> str:
    return chr(SYLLABLE_BASE + lead * 588 + vowel * 28 + tail)


def _tailed(stem: str, tail: int) -> str:
    """The stem with another final consonant: 추 + ㅂ → 춥."""
    lead, vowel, _ = _parts(stem[-1]) or (0, 0, 0)
    return stem[:-1] + _join(lead, vowel, tail)


def _before_vowel(stem: str) -> list[str]:
    """Stems that look like this one before a vowel: 들 → 듣, 들; 지 → 짓, 지; 추우 → 춥, 추우."""
    parts = _parts(stem[-1]) if stem else None
    if parts is None:
        return []
    lead, vowel, tail = parts
    if tail == T_L and stem.endswith(D_STEMS):
        return [_tailed(stem, T_D), stem]
    out = [stem]
    if tail == T_NONE:
        before = _parts(stem[-2]) if len(stem) > 1 else None
        if lead == L_NG and vowel in (V_U, V_O) and before and before[2] == T_NONE:
            out.insert(0, _tailed(stem[:-1], T_B))
        else:
            out.append(_tailed(stem, T_S))
    return out


def _of_infinitive(form: str) -> list[str]:
    """The stems whose 아/어 form this is: 먹어 → 먹, 가 → 가, 마셔 → 마시, 추워 → 춥, 몰라 → 모르, 써 → 쓰, 해 → 하."""
    parts = _parts(form[-1]) if form else None
    if parts is None or parts[2] != T_NONE:
        return []
    lead, vowel, _ = parts
    rest = form[:-1]
    before = _parts(rest[-1]) if rest else None
    if lead == L_NG and vowel == V_YEO and rest.endswith("하"):  # 하여
        return [rest]
    out: list[str] = []
    if lead == L_NG and vowel in (V_A, V_EO) and before:
        if before[2] == T_NONE:  # 지어 → 짓, 되어 → 되
            out += [_tailed(rest, T_S), rest] if before[1] not in (V_OE, V_I) or rest[-1] in "지이" else [rest]
        else:
            out += _before_vowel(rest)
    if before and before[2] == T_L and lead == L_R and vowel in (V_A, V_EO):  # 몰라 → 모르, 불러 → 부르
        out.append(_tailed(rest, T_NONE) + "르")
    if before and before[2] == T_NONE and lead == L_NG and vowel in (V_WO, V_WA):  # 추워 → 춥, 도와 → 돕
        out.append(_tailed(rest, T_B))
    contracted = {V_WA: V_O, V_WO: V_U, V_YEO: V_I, V_WAE: V_OE}.get(vowel)
    if vowel == V_AE and lead == L_H:  # 해 → 하
        contracted = V_A
    if contracted is not None:
        out.append(rest + _join(lead, contracted, T_NONE))
    if vowel == V_YEO:
        out.append(form)  # 켜, 펴
    if vowel in (V_A, V_EO, V_AE):
        out.append(form)  # 가, 서, 내
        if vowel != V_AE:  # 써 → 쓰, 바빠 → 바쁘
            out.append(rest + _join(lead, V_EU, T_NONE))
        elif lead != L_H and rest or lead in (0, 3):  # 그래 → 그렇, 빨개 → 빨갛, 어때 → 어떻
            out += [rest + _join(lead, V_EO, T_H), rest + _join(lead, V_A, T_H)]
    elif contracted is None and vowel not in (V_EU, V_I, V_U, V_O):
        out.append(form)  # 세
    return out


def _uncontract(stem: str) -> list[str]:
    """The stem before a past tense or a contracted 아/어 ending: 갔→가, 왔→오, 했→하, 마셨→마시, 됐→되, 좋았→좋."""
    parts = _parts(stem[-1]) if stem else None
    if parts is None:
        return []
    if parts[2] == T_SS:
        return _of_infinitive(_tailed(stem, T_NONE))
    return _of_infinitive(stem) if parts[2] == T_NONE and parts[1] not in (V_A, V_EO) else []


def _plain(stem: str) -> list[str]:
    """What a stem before an ending that leaves it alone can be: a past or future tense undone, an honorific, itself."""
    parts = _parts(stem[-1]) if stem else None
    if parts is None:
        return []
    if stem[-1] == "겠" and len(stem) > 1:
        return _plain(stem[:-1])
    if parts[2] == T_SS and stem[-1] not in "있겠":
        past = _uncontract(stem)
        return [s for one in past for s in (_honorific(one))]
    return _honorific(stem)


def _honorific(stem: str) -> list[str]:
    """하시 → 하시, 하; 읽으시 → 읽; 가 → 가."""
    if stem.endswith("으시") and len(stem) > 2:
        return _before_vowel(stem[:-2])
    if stem.endswith("시") and len(stem) > 1:
        return [stem, *_open(stem[:-1])]
    return [stem]


def _open(stem: str) -> list[str]:
    """A stem before an ending of the 으 kind that shows none: 가(면) → 가, and 추우(면) → 춥, 만드(세요) → 만들."""
    parts = _parts(stem[-1]) if stem else None
    if parts is None:
        return []
    if parts[2] != T_NONE:
        return [stem] if parts[2] == T_L else []  # 만들면
    return [*(_before_vowel(stem) if parts[0] == L_NG and parts[1] in (V_U, V_O) else [stem]), _tailed(stem, T_L)]


def _stems(word: str) -> list[str]:
    """Possible verb or adjective stems of a word as written, most likely first."""
    out: list[str] = []
    # an ending joined to the last syllable: 갑+니다, 간+다, 갈+게요, 추운, 만든, 그런
    for tail, endings in ((T_B, B_ENDINGS), (T_N, N_ENDINGS), (T_L, L_ENDINGS)):
        for ending in endings:
            base = word[: len(word) - len(ending)] if word.endswith(ending) else ""
            parts = _parts(base[-1]) if base else None
            if parts is None or parts[2] != tail or base[-1] == "습":
                continue
            bare = _tailed(base, T_NONE)
            if base[-1] in "은을읍" and len(base) > 1 and (before := _parts(base[-2])) and before[2] != T_NONE:
                out += _plain(base[:-1]) if before[2] == T_SS else _before_vowel(base[:-1])  # 먹은, 들을, 먹었을
                continue
            if base[-1] in "은을" and len(base) > 1 and not ending:  # 지은 → 짓
                out.append(_tailed(base[:-1], T_S))
            if bare[-1] == "시" and len(bare) > 1:
                out += _honorific(bare)
                continue
            if tail == T_L and ending == "":
                out.append(base)  # 만들, 살
            out += _open(bare)
            if tail == T_N and parts[1] in (V_A, V_EO, V_YA) and len(base) > 1:  # 그런 → 그렇, 빨간 → 빨갛
                out.append(_tailed(base, T_H))
    for ending in ENDINGS:
        if word.endswith(ending) and len(word) > len(ending):
            base = word[: -len(ending)]
            out += _plain(base)
            parts = _parts(base[-1])
            if ending[0] in "는네니나느" and parts and parts[2] == T_NONE:  # ㄹ falls away before ㄴ: 아는 → 알, 만드는 → 만들
                out.append(_tailed(base, T_L))
    for ending in EU_ENDINGS:
        if word.endswith(ending) and len(word) > len(ending):
            base = word[: -len(ending)]
            if base.endswith("으") and len(base) > 1:
                before = _parts(base[-2])
                out += _plain(base[:-1]) if before and before[2] == T_SS else _before_vowel(base[:-1])
            else:
                out += _open(base)
                if ending == "세요":  # 계세요 → 계시
                    out.append(base + "시")
    for ending in A_ENDINGS:
        if word.endswith(ending) and len(word) > len(ending):
            form = word[: len(word) - len(ending)]
            if ending in ("요", "", "서", "서도", "도", "야") and (parts := _parts(form[-1])) and parts[2] == T_SS:
                continue
            for stem in _past_or_infinitive(form):
                out += _honorific(stem) if ending else [stem]
    return [s for s in dict.fromkeys(out) if s and HANGUL.search(s[-1])]


def _past_or_infinitive(form: str) -> list[str]:
    """먹어 → 먹; and with a past tense before 어: 먹었어 → 먹, 갔어 → 가."""
    if len(form) > 1 and form[-1] == "어" and (parts := _parts(form[-2])) and parts[2] == T_SS and form[-2] != "있":
        return _uncontract(form[:-1]) if form[-2] != "겠" else _plain(form[:-1])
    return _of_infinitive(form)


def _nouns(word: str) -> list[str]:
    """The word without the particles after it: 공원에 → 공원, 사람들이 → 사람, 학교에서는 → 학교."""
    out: list[str] = []
    left = [word]
    for _ in range(PARTICLES_IN_A_ROW):
        left = [w[: -len(p)] for w in left for p in PARTICLES if w.endswith(p) and len(w) > len(p)]
        out += left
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

    if text in COMMON:
        candidates.insert(0, COMMON[text])
    candidates = [c for c in dict.fromkeys(candidates) if c != text and HANGUL.search(c)]
    if split or is_predicate(tags, pos):
        best = candidates[0] if candidates else text
    else:
        best = text  # a word the model left whole: only the dictionary can tell 아이 (child) from 공원에 (공원 + 에)
    others = tuple(c for c in candidates if c != best)
    return best, others
