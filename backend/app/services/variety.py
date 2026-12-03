"""Variety: what kind of thing each suggestion is, so a list mixes kinds instead of repeating one.

Ranked by score alone, suggestions drift toward more of the same: channels made for learners measure closest to your
level, so they would fill every screen, and content above your level would never be seen. Each candidate gets labels
worked out from what is already stored (title, channel or site, where it was found; no network request):

  audience  'learner' (made for learners: lessons, slow news, graded readers, Comprehensible Input Wiki channels) or
            'native' (made for people who speak the language: news, documentaries, interviews, vlogs, podcasts …)
  format    what it is: lesson, news, documentary, interview, vlog, travel, cooking, science, history, story, music,
            comedy, sport, tech, culture, talk; None when nothing says
  reach     'challenge' (above your level), 'easy' (well below it) or None (in your band)

compose() then builds the list:
  1. Items in your band are placed one by one (ranker.diversify): the best score first, less a penalty for
     resembling the last few placed (same channel or site, same format, same audience, similar topic, same length),
     plus a bonus for whichever of learner and native content the recent places have too little of. A channel or site
     takes at most OWNER_CAP of any OWNER_WINDOW neighbouring places while others are waiting.
  2. Content outside your band is never dropped: every REACH_EVERY-th place (from the REACH_FIRST-th) goes to the best
     of it, two challenges for each easy one, and once your band runs out the rest follows. Your level decides where
     something goes in the list, not whether you can find it.
The labels are also sent with each suggestion, so a card can say "for learners", "documentary" or "challenge".
"""

from __future__ import annotations

import json
import re
from functools import lru_cache
from typing import Any, Callable

from sqlalchemy import Connection, text

REACH_FIRST, REACH_EVERY = 5, 8  # the 6th place, then every 8th, goes to content outside your band
CHALLENGE_PER_EASY = 2
REACH_SCREEN, REACH_LOOKAHEAD = 24, 12  # a challenge's channel shouldn't be one already in the last 24 places

# Words in titles, channel and site names that say who something is made for and what it is. Matched case-blind as
# the start of a word (so "doku" finds "Dokumentation"); a trailing "$" asks for the whole word. Scripts without
# spaces between words (Japanese, Chinese) are matched anywhere.
LEARNER_WORDS = (
    # English and international
    "learn", "study german", "study spanish", "study french", "study japanese", "study korean", "study chinese",
    "study italian", "study russian", "study portuguese", "lesson", "for beginners", "beginner", "learners", "comprehensible", "slow ", "easy ", "grammar",
    "vocabulary", "pronunciation", "language course", "listening practice", "graded reader", "jlpt", "hsk", "topik$",
    "dele$", "delf$", "telc$", "goethe-zertifikat", "a1$", "a2$", "b1$", "b2$", "c1$", "a1-", "a2-", "b1-", "b2-",
    # German
    "deutsch lernen", "lernen", "lektion", "deutschkurs", "für anfänger", "anfänger", "langsam", "einfach deutsch",
    "einfaches deutsch", "leichte sprache", "grammatik", "wortschatz", "vokabeln", "aussprache", "deutsch als fremdsprache",
    "daf$", "lernende",
    # Spanish, Portuguese, Italian, French, Romanian
    "aprender", "aprende", "lección", "lecciones", "español fácil", "español para", "para extranjeros", "para principiantes",
    "comprensible", "vocabulario", "gramática", "pronunciación", "aula de", "português para", "compreensível", "imparare",
    "lezione", "per stranieri", "italiano facile", "apprendre", "leçon", "français facile", "fle$", "grammaire",
    "vocabulaire", "învață", "învăța", "lecție", "pentru străini",
    # Russian
    "учить", "урок", "для начинающих", "для иностранцев", "рки$", "грамматика",
    # Japanese, Korean, Chinese
    "日本語学習", "日本語の勉強", "やさしい日本語", "にほんご", "聴解", "初級", "中級", "한국어 배우기", "한국어 수업", "한국어 공부",
    "학습자", "学中文", "学汉语", "中文学习", "汉语学习", "慢速", "初学者",
    # Hindi, Bengali, Arabic
    "सीखें", "सीखिए", "শিখুন", "শেখা", "تعلم العربية", "تعلم اللغة", "دروس",
)

FORMAT_WORDS: dict[str, tuple[str, ...]] = {
    "lesson": ("lesson", "lektion", "lección", "leçon", "lezione", "lecție", "урок", "grammar", "grammatik", "gramática",
               "grammaire", "vocabulary", "wortschatz", "vokabeln", "vocabulario", "vocabulaire", "pronunciation",
               "aussprache", "文法", "문법", "语法"),
    "news": ("news", "nachrichten", "tagesschau", "heute journal", "noticias", "notícias", "actualités", "notizie",
             "telegiornale", "новости", "ニュース", "뉴스", "新闻", "新聞", "समाचार", "খবর", "أخبار", "știri", "stiri"),
    "documentary": ("doku", "documentary", "documental", "documentaire", "documentario", "documentário", "documentar",
                    "reportage", "reportaje", "reportagem", "документальн", "репортаж", "ドキュメンタリー", "다큐", "纪录片",
                    "紀錄片", "वृत्तचित्र", "ডকুমেন্টারি", "وثائقي"),
    "interview": ("interview", "entrevista", "intervista", "интервью", "インタビュー", "인터뷰", "采访", "採訪", "访谈", "訪談",
                  "साक्षात्कार", "इंटरव्यू", "সাক্ষাৎকার", "مقابلة", "interviu", "im gespräch", "talkshow", "talk show"),
    "vlog": ("vlog", "a day in", "mein tag", "mein alltag", "un día conmigo", "routine", "день из жизни", "ブイログ", "브이로그"),
    "travel": ("reise", "travel", "viaje", "voyage", "viaggio", "viagem", "путешеств", "旅行", "여행", "旅游", "यात्रा",
               "ভ্রমণ", "سفر$", "călători"),
    "cooking": ("rezept", "kochen", "recipe", "cooking", "receta", "cocina", "recette", "cuisine", "ricetta", "receita",
                "рецепт", "レシピ", "요리", "레시피", "菜谱", "做饭", "रेसिपी", "রেসিপি", "وصفة", "rețet"),
    "science": ("wissenschaft", "science", "ciencia", "scienza", "ciência", "наука", "научн", "科学", "과학", "विज्ञान",
                "বিজ্ঞান", "علوم", "științ", "physik", "physics", "biolog", "astronom", "chemie", "chemistry"),
    "history": ("history", "historia", "histoire", "storia", "história", "история", "историческ", "歴史", "역사", "历史",
                "歷史", "इतिहास", "ইতিহাস", "تاريخ", "istori", "geschichte der", "deutsche geschichte", "zeitgeschichte"),
    "story": ("märchen", "hörbuch", "audiobook", "kurzgeschichte", "cuento", "audiolibro", "conte$", "contes", "fiaba",
              "favola", "conto$", "сказк", "рассказ", "昔話", "童話", "동화", "故事", "कहानी", "গল্প", "قصة", "poveste"),
    "music": ("song", "lied$", "lieder", "musik", "music", "canción", "chanson", "canzone", "música", "песня", "歌$",
              "노래", "歌曲", "गाना", "গান$", "أغنية", "cântec", "official video", "musikvideo"),
    "comedy": ("comedy", "sketch", "satire", "kabarett", "comedia", "humor", "humour", "commedia", "комеди", "юмор",
               "お笑い", "漫才", "코미디", "喜剧", "相声", "कॉमेडी", "কমেডি", "كوميدي"),
    "sport": ("fußball", "fussball", "bundesliga", "football", "fútbol", "calcio", "futebol", "футбол", "サッカー",
              "스포츠", "축구", "足球", "体育", "क्रिकेट", "ক্রিকেট", "كرة القدم", "fotbal", "sport$"),
    "tech": ("technik", "technology", "tech$", "tecnología", "technologie", "tecnologia", "технолог", "テクノロジー",
             "기술", "科技", "तकनीक", "প্রযুক্তি", "تقنية", "tehnologi", "smartphone", "künstliche intelligenz"),
    "culture": ("kunst", "kultur", "culture", "cultura", "культур", "искусств", "文化", "문화", "艺术", "संस्कृति",
                "সংস্কৃতি", "ثقافة", "cultur", "museum", "museo", "musée"),
}
FORMAT_LABELS = {
    "lesson": "lesson", "news": "news", "documentary": "documentary", "interview": "interview", "vlog": "vlog",
    "travel": "travel", "cooking": "cooking", "science": "science", "history": "history", "story": "story",
    "music": "music", "comedy": "comedy", "sport": "sport", "tech": "tech", "culture": "culture", "talk": "talk",
    "encyclopedia": "encyclopedia",
}


class _Words:
    """A word list, matched case-blind as the start of a word (so "doku" finds "Dokumentation"); a trailing "$" asks
    for the whole word. Words in scripts written without spaces (Japanese, Chinese) or with joined letters (Devanagari,
    Bengali) match anywhere. Plain substring search, then a look at the letters around it: much quicker than one big
    regular expression over hundreds of words."""

    def __init__(self, words: tuple[str, ...]) -> None:
        self.words = []
        for word in words:
            whole = word.endswith("$")
            word = word.rstrip("$").casefold()
            first = word[:1]
            starts = (first.isascii() and first.isalpha()) or "À" <= first <= "ۿ"  # Latin, Cyrillic, Arabic …
            self.words.append((word, starts, whole))

    def search(self, text_: str) -> bool:
        for word, starts, whole in self.words:
            at = text_.find(word)
            while at != -1:
                end = at + len(word)
                if (not starts or at == 0 or not text_[at - 1].isalpha()) and (not whole or end == len(text_) or not text_[end].isalpha()):
                    return True
                at = text_.find(word, at + 1)
        return False


_LEARNER = _Words(LEARNER_WORDS)
_FORMATS = [(name, _Words(words)) for name, words in FORMAT_WORDS.items()]
NATIVE_SECTION = re.compile(r"native|nativ|nativo|natif|для носителей|ネイティブ", re.IGNORECASE)


@lru_cache(maxsize=65_536)  # the same titles come back every time the list is ranked
def _labels_of(text_: str) -> tuple[bool, str | None]:
    text_ = text_.casefold()
    learner = _LEARNER.search(text_)
    for name, words in _FORMATS:
        if words.search(text_):
            return learner, name
    return learner, None


# None of the languages taught is English, so a title written in English is aimed at learners ("The 10 most common
# interview questions: with answers for you"). Two of these words are needed, none of which is a word in the other
# languages ("do" is Portuguese, "are" Romanian, "in" German and Italian, so they're left out).
ENGLISH_WORDS = frozenset(
    "the your you with what how why when for and this that these most my our to of about questions answers phrases "
    "words should every which".split()
)


def _english_title(title: str) -> bool:
    import re

    return sum(word in ENGLISH_WORDS for word in re.findall(r"[a-z]+", title.casefold())) >= 2


def classify(item: dict[str, Any], learner_owners: frozenset[str] = frozenset()) -> tuple[str, str | None]:
    """(audience, format) for one item, from its title, channel or site, and how it was found."""
    from app.services.catalog import name_key

    words = " ".join(str(item.get(k) or "") for k in ("title", "creator", "site"))
    learner, fmt = _labels_of(words)
    learner = learner or _english_title(str(item.get("title") or ""))
    meta_audience = item.get("_meta_audience")
    if meta_audience in ("learner", "native"):
        audience = meta_audience
    elif learner or name_key(item.get("site") or item.get("creator") or "") in learner_owners:
        audience = "learner"
    else:
        audience = "native"
    if fmt is None:
        if item.get("type") == "podcast_episode":
            fmt = "talk"
        elif (item.get("site") or "").casefold().startswith("wikipedia"):
            fmt = "encyclopedia"
        elif audience == "learner":
            fmt = "lesson"
    return audience, fmt


def learner_owners(conn: Connection, lang: str) -> frozenset[str]:
    """Channels and feeds made for learners: those on the Comprehensible Input Wiki (other than its sections of native
    content) and feeds marked `learner: true` in config/sources.yaml (stored with their articles)."""
    from app.services.catalog import name_key

    rows = conn.execute(
        text(
            "SELECT name, config_json FROM content_sources WHERE language_code = :l AND origin = 'ci_wiki' "
            "AND kind = 'youtube_channel'"
        ),
        {"l": lang},
    ).all()
    out: set[str] = set()
    for name, config_json in rows:
        config = json.loads(config_json or "{}")
        if NATIVE_SECTION.search(str(config.get("section") or "")):
            continue
        out.add(name_key(name))
        if config.get("channel"):
            out.add(name_key(config["channel"]))
    return frozenset(out)


def reach_of(item: dict[str, Any]) -> str | None:
    band = item.get("band")
    if band == "too_hard":
        return "challenge"
    if band == "too_easy":
        return "easy"
    return None


def label(items: list[dict[str, Any]], owners: frozenset[str]) -> None:
    """Set each item's `audience`, `format` and `reach` (sent to the app) in place."""
    for item in items:
        item["audience"], item["format"] = classify(item, owners)
        item["reach"] = reach_of(item)


# ------------------------------------------------------------------ composing the list


def interleave_reach(core: list[dict[str, Any]], reach: list[dict[str, Any]], score_of: Callable[[dict[str, Any]], float],
                     *, first: int = REACH_FIRST, every: int = REACH_EVERY) -> list[dict[str, Any]]:
    """Your band's list with content outside it placed at regular intervals (best first, mostly challenges), then the
    rest of it after the band runs out. Nothing is dropped."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    challenges = sorted((i for i in reach if i.get("reach") == "challenge"), key=lambda i: (-score_of(i), i["id"]))
    easy = sorted((i for i in reach if i.get("reach") != "challenge"), key=lambda i: (-score_of(i), i["id"]))
    taken = 0

    def owner(item: dict[str, Any]) -> str:
        return name_key(owner_of(item.get("type", ""), item.get("creator"), item.get("site")) or f"#{item['id']}")

    def next_reach() -> dict[str, Any] | None:
        nonlocal taken
        want_easy = taken % (CHALLENGE_PER_EASY + 1) == CHALLENGE_PER_EASY
        source = (easy or challenges) if want_easy else (challenges or easy)
        if not source:
            return None
        taken += 1
        # the best one from a channel or site not already in the last screenful, if there is one near the top
        recent = {owner(i) for i in out[-REACH_SCREEN:]}
        index = next((n for n, i in enumerate(source[:REACH_LOOKAHEAD]) if owner(i) not in recent), 0)
        return source.pop(index)

    out: list[dict[str, Any]] = []
    queue = list(core)
    while queue:
        position = len(out)
        if position >= first and (position - first) % every == 0:
            extra = next_reach()
            if extra is not None:
                out.append(extra)
                continue
        out.append(queue.pop(0))
    rest = sorted(challenges + easy, key=lambda i: (-score_of(i), i["id"]))
    return out + rest


def owner_runs(items: list[dict[str, Any]], window: int) -> int:
    """The most places one channel or site takes in any `window` neighbouring places (for tests and checks)."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    owners = [name_key(owner_of(i["type"], i.get("creator"), i.get("site")) or f"#{i['id']}") for i in items]
    best = 0
    for start in range(max(1, len(owners) - window + 1)):
        chunk = owners[start : start + window]
        best = max(best, max((chunk.count(o) for o in set(chunk)), default=0))
    return best
