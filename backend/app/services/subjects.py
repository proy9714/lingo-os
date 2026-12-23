"""What a suggestion is about: one of sixteen subjects (food, travel, history …), in every language taught.

The format says what kind of thing it is (a documentary, an interview: services/variety.py); the subject says what it's
about. Both can be liked or turned down (services/preferences.py), and a list is mixed by both. Unlike the topic words of
taste.py, which need an item's whole text, a subject can be told for things not analysed yet. In order:

  1. the title, then the description, the channel or the site's name: words listed here
  2. the words of an analysed item: at least MIN_LEMMAS different ones of a subject, clearly more than of any other
  3. its channel, show or site, when most of what is known of it is about one subject

The words are matched like variety.py's: case-blind, from the start of a word ("koch" finds "Kochshow"); a trailing "$"
asks for the whole word. The phone uses the same list (frontend/src/generated/ranking.ts, made by `lingo phone export`).
"""

from __future__ import annotations

from collections import Counter, defaultdict
from functools import lru_cache
from typing import Any

from sqlalchemy import Connection, text

SUBJECT_WORDS: dict[str, tuple[str, ...]] = {
    "crime": (
        "krimi", "true crime", "verbrechen", "mordfall", "crimen", "crímenes", "asesinat", "faits divers", "enquête criminelle", "crimine",
        "omicid", "crime$", "assassin", "crimă", "преступлен", "убийств", "事件簿", "未解決", "犯罪", "범죄", "살인", "अपराध", "অপরাধ", "جريمة", "جرائم",
    ),
    "cooking": (
        "rezept", "koch$", "kochen", "kocht$", "kochshow", "backen", "essen$", "küche", "lebensmittel", "recipe", "cooking", "food$", "receta", "cocina",
        "comida", "gastronom", "recette", "cuisine", "ricetta", "ricette", "cucina", "receita", "culinár", "comida", "rețet", "bucătări", "mâncare",
        "рецепт", "кухн", "готовим", "еда$", "レシピ", "料理", "グルメ", "食べ", "요리", "레시피", "먹방", "맛집", "음식", "菜谱", "做饭", "美食", "रेसिपी", "खाना",
        "রেসিপি", "রান্না", "وصفة", "وصفات", "طبخ", "أكل$",
    ),
    "travel": (
        "reise", "urlaub", "travel", "viaje", "viajar", "voyage", "viaggi", "viagem", "viagens", "turism", "tourism", "vacanz", "vacances", "vacaciones",
        "călători", "excursi", "путешеств", "поездк", "旅行", "観光", "旅$", "여행", "旅游", "旅行", "यात्रा", "घूमने", "ভ্রমণ", "سفر$", "السفر", "رحلة", "سياحة",
    ),
    "history": (
        "geschichte der", "geschichte des", "geschichte von", "deutsche geschichte", "zeitgeschichte", "mittelalter", "weltkrieg", "antike", "historisch",
        "history", "historia de", "historia del", "histórico", "edad media", "guerra civil", "histoire de", "histoire du", "moyen âge", "guerre mondiale",
        "storia di", "storia del", "medioevo", "história d", "istoria", "istoric", "история", "истори", "война", "歴史", "戦国", "江戸", "역사", "조선", "历史",
        "歷史", "朝代", "इतिहास", "ইতিহাস", "تاريخ",
    ),
    "science": (
        "wissenschaft", "forschung", "forscher", "physik", "biolog", "astronom", "weltraum", "universum", "chemie", "science", "physics", "chemistry",
        "ciencia", "científic", "investigación", "universo", "espacio exterior", "scientifi", "recherche scientifique", "univers$", "scienz", "ricerca scientifica",
        "ciência", "cientist", "științ", "cercetăt", "наука", "научн", "учён", "космос", "科学", "宇宙", "研究", "과학", "우주", "विज्ञान", "अंतरिक्ष", "বিজ্ঞান",
        "মহাকাশ", "علوم", "العلم$", "الفضاء",
    ),
    "nature": (
        "natur$", "tiere", "tier$", "wald$", "umwelt", "klima", "garten", "wildnis", "nature$", "animal", "wildlife", "naturaleza", "medio ambiente",
        "clima$", "bosque", "faune", "forêt", "climat", "natura$", "foresta", "ambiente$", "natureza", "bicho", "floresta", "animale", "pădure", "mediu$",
        "природ", "животн", "климат", "自然", "動物", "森$", "気候", "자연", "동물", "기후", "动物", "气候", "प्रकृति", "जानवर", "জলবায়ু", "প্রকৃতি", "প্রাণী", "طبيعة",
        "الطبيعة", "حيوان", "مناخ",
    ),
    "tech": (
        "technik", "technolog", "tech$", "smartphone", "künstliche intelligenz", "computer", "software", "roboter", "tecnolog", "inteligencia artificial",
        "ordenador", "informática", "numérique", "intelligence artificielle", "ordinateur", "informatica", "intelligenza artificiale", "inteligência artificial",
        "tehnologi", "inteligența artificială", "технолог", "искусственный интеллект", "смартфон", "テクノロジー", "人工知能", "スマホ", "기술", "인공지능", "스마트폰",
        "科技", "人工智能", "手机", "तकनीक", "टेक्नोलॉजी", "মোবাইল", "প্রযুক্তি", "تقنية", "تكنولوجيا", "الذكاء الاصطناعي",
    ),
    "sport": (
        "fußball", "fussball", "bundesliga", "sport$", "football", "olympi", "fútbol", "deporte", "baloncesto", "calcio", "basket", "tennis", "futebol",
        "esporte", "desporto", "fotbal", "футбол", "спорт", "хокке", "サッカー", "野球", "相撲", "スポーツ", "스포츠", "축구", "야구", "足球", "篮球", "体育", "क्रिकेट",
        "खेल", "ক্রিকেট", "ফুটবল", "كرة القدم", "رياضة",
    ),
    "music": (
        "song", "lied$", "lieder$", "musik", "music", "konzert", "canción", "canciones", "chanson", "canzon", "música", "músic", "musique", "musica",
        "песн", "музык", "концерт", "cântec", "muzic", "歌$", "音楽", "노래", "음악", "歌曲", "音乐", "गाना", "संगीत", "গান$", "সঙ্গীত", "أغنية", "أغاني", "موسيقى",
    ),
    "film": (
        "kinofilm", "filmkritik", "spielfilm", "serie$", "hollywood", "schauspieler", "movie", "cinema", "película", "cine$", "actriz", "cinéma", "série$",
        "acteur", "filme$", "film$", "attore", "ator$", "atriz", "фильм", "кино", "сериал", "актёр", "映画", "アニメ", "ドラマ", "영화", "드라마", "电影", "电视剧", "动漫",
        "फिल्म", "सिनेमा", "সিনেমা", "চলচ্চিত্র", "فيلم", "أفلام", "مسلسل", "سينما",
    ),
    "games": (
        "gaming", "videospiel", "let's play", "minecraft", "nintendo", "playstation", "brettspiel", "gameplay", "videojuego", "jeu vidéo", "jeux vidéo",
        "videogioc", "videogame", "jocuri video", "видеоигр", "геймплей", "ゲーム", "実況", "게임", "游戏", "遊戲", "गेम", "গেম", "ألعاب الفيديو", "timeguessr", "geoguessr",
    ),
    "culture": (
        "kunst$", "künstler", "kultur", "literatur", "museum", "theater", "bücher", "philosoph", "culture", "cultura", "arte$", "literatura", "museo", "teatro",
        "libros", "filosof", "littérature", "musée", "théâtre", "livre$", "livres", "letteratura", "libri$", "livros", "artă$", "muzeu", "cărți", "культур",
        "искусств", "литератур", "музей", "театр", "философ", "книг", "文化", "美術", "文学", "読書", "문화", "예술", "문학", "艺术", "藝術", "文学", "संस्कृति", "साहित्य",
        "कला$", "সংস্কৃতি", "সাহিত্য", "ثقافة", "الثقافة", "أدب$", "الفن$", "فنون",
    ),
    "society": (
        "politik", "gesellschaft", "regierung", "bundestag", "wahl$", "wahlen", "krieg$", "politic", "society", "government", "election", "política", "sociedad",
        "gobierno", "elecciones", "politique", "société", "gouvernement", "élection", "società", "governo", "elezioni", "sociedade", "eleições", "societate",
        "guvern", "alegeri", "politică", "политик", "обществ", "правительств", "выбор", "社会", "政治", "選挙", "정치", "사회", "대통령", "선거", "政府", "राजनीति",
        "समाज", "सरकार", "चुनाव", "রাজনীতি", "সমাজ", "সরকার", "নির্বাচন", "سياسة", "السياسة", "مجتمع", "حكومة", "انتخابات",
    ),
    "business": (
        "wirtschaft", "börse", "finanz", "unternehm", "geld$", "aktien", "business", "economy", "finance", "money$", "economía", "empresa", "dinero", "finanzas",
        "économi", "entreprise", "argent$", "economia", "azienda", "soldi$", "finança", "dinheiro", "economie", "afaceri", "bani$", "экономик", "бизнес", "деньги",
        "финанс", "経済", "ビジネス", "お金", "投資", "경제", "비즈니스", "주식", "经济", "商业", "投资", "अर्थव्यवस्था", "व्यापार", "पैसा", "অর্থনীতি", "ব্যবসা", "اقتصاد", "الاقتصاد", "أعمال$",
    ),
    "health": (
        "gesund", "medizin", "krankheit", "psycholog", "fitness", "yoga", "ernährung", "schlaf$", "health", "medicine", "salud", "medicina", "enfermedad",
        "psicolog", "santé", "médecin", "maladie", "salute", "malatti", "saúde", "saude", "doença", "sănăt", "medicin", "psiholog", "здоров", "медицин",
        "психолог", "болезн", "健康", "医療", "病気", "心理", "건강", "의학", "심리", "医学", "疾病", "स्वास्थ्य", "सेहत", "योग", "স্বাস্থ্য", "রোগ$", "صحة", "الصحة", "طب$", "نفسي",
    ),
    "everyday": (
        "alltag", "mein tag", "wohnung", "familie", "einkaufen", "arbeitsleben", "routine", "daily life", "a day in", "vida diaria", "vida cotidiana", "mi día",
        "un día en", "familia", "vie quotidienne", "ma journée", "famille", "vita quotidiana", "la mia giornata", "famiglia", "dia a dia", "rotina", "família",
        "viața de zi", "ziua mea", "повседневн", "мой день", "семь", "日常", "一日$", "暮らし", "家族", "일상", "하루", "가족", "日常", "生活$", "家庭", "दिनचर्या", "परिवार",
        "দৈনন্দিন", "পরিবার", "يومي$", "يوميات", "الحياة اليومية", "عائلة",
    ),
}
SUBJECTS = tuple(SUBJECT_WORDS)
MIN_LEMMAS, LEAD = 3, 1.5  # an analysed item is about a subject when it has this many of its words, and this lead over the next
OWNER_MIN, OWNER_SHARE = 4, 0.6  # a channel is about a subject when at least 4 of its items are known, 60% of them about it


def _matchers():  # noqa: ANN202
    from app.services.variety import _Words

    return [(name, _Words(words)) for name, words in SUBJECT_WORDS.items()]


_COMPILED: list[tuple[str, Any]] = []


@lru_cache(maxsize=65_536)
def subject_in(text_: str) -> str | None:
    """The subject whose words come up most in a line of text (the first listed at a tie)."""
    if not _COMPILED:
        _COMPILED.extend(_matchers())
    folded = text_.casefold()
    best, most = None, 0
    for name, words in _COMPILED:
        hits = words.count(folded)
        if hits > most:
            best, most = name, hits
    return best


def of_text(item: dict[str, Any]) -> str | None:
    """From the title, else the description, else who made it."""
    for value in (item.get("title"), item.get("_description"), " ".join(str(item.get(k) or "") for k in ("creator", "site"))):
        if value and (found := subject_in(str(value)[:600])):
            return found
    return None


_LEMMAS: dict[tuple[str, str], tuple[tuple, dict[int, str]]] = {}


def _lemma_subjects(conn: Connection, lang: str) -> dict[int, str]:
    """Which of the language's words belong to a subject (kept until new words arrive)."""
    version = tuple(conn.execute(text("SELECT COUNT(*), MAX(id) FROM lexemes WHERE language_code = :l"), {"l": lang}).one())
    key = (str(conn.engine.url), lang)
    known = _LEMMAS.get(key)
    if known and known[0] == version:
        return known[1]
    rows = conn.execute(
        text("SELECT id, lemma FROM lexemes WHERE language_code = :l AND is_proper = 0 AND freq_rank BETWEEN 300 AND 40000"), {"l": lang}
    ).all()
    found = {int(i): s for i, lemma in rows if (s := subject_in(str(lemma)))}
    _LEMMAS[key] = (version, found)
    return found


def of_words(conn: Connection, lang: str, item_ids: list[int]) -> dict[int, str]:
    """Analysed items by the words in them."""
    if not item_ids:
        return {}
    lemmas = _lemma_subjects(conn, lang)
    if not lemmas:
        return {}
    wanted = set(item_ids)
    different: dict[int, Counter[str]] = defaultdict(Counter)
    ids = sorted(lemmas)
    for start in range(0, len(ids), 500):
        rows = conn.connection.cursor().execute(
            f"SELECT content_item_id, lexeme_id FROM content_lemmas WHERE lexeme_id IN ({','.join(map(str, ids[start:start + 500]))})"
        )
        for item_id, lexeme in rows:
            if item_id in wanted:
                different[item_id][lemmas[lexeme]] += 1
    return {i: s for i, counts in different.items() if (s := clear_winner(counts))}


def clear_winner(counts: dict[str, int]) -> str | None:
    ordered = sorted(counts.items(), key=lambda kv: (-kv[1], SUBJECTS.index(kv[0])))
    if not ordered or ordered[0][1] < MIN_LEMMAS:
        return None
    return ordered[0][0] if len(ordered) == 1 or ordered[0][1] >= LEAD * ordered[1][1] else None


def owners_subjects(known: list[tuple[str, str | None]]) -> dict[str, str]:
    """(owner key, subject or None) of everything known → the owners that are mostly about one subject."""
    total: Counter[str] = Counter()
    per: dict[str, Counter[str]] = defaultdict(Counter)
    for owner, subject in known:
        if not owner:
            continue
        total[owner] += 1
        if subject:
            per[owner][subject] += 1
    out = {}
    for owner, counts in per.items():
        subject, n = max(counts.items(), key=lambda kv: (kv[1], -SUBJECTS.index(kv[0])))
        if total[owner] >= OWNER_MIN and n >= OWNER_SHARE * total[owner]:
            out[owner] = subject
    return out


_TOLD: dict[tuple[str, str], tuple[tuple, dict[int, str], dict[str, str], dict[int, str]]] = {}


def _told(conn: Connection, lang: str) -> tuple[dict[int, str], dict[str, str]]:
    """Subject per item and per owner over everything in the language, kept until something is added or analysed."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    version = tuple(
        conn.execute(
            text("SELECT COUNT(*), MAX(ci.id), COUNT(ca.content_item_id), MAX(ca.analyzed_at) FROM content_items ci "
                 "LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.language_code = :l"), {"l": lang}
        ).one()
    )
    key = (str(conn.engine.url), lang)
    known = _TOLD.get(key)
    if known and known[0] == version:
        return known[1], known[2]
    rows = conn.execute(
        text("SELECT ci.id, ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site'), json_extract(ci.metadata_json, '$.description'), "
             "ca.content_item_id IS NOT NULL FROM content_items ci LEFT JOIN content_analysis ca ON ca.content_item_id = ci.id "
             "WHERE ci.language_code = :l"), {"l": lang}
    ).all()
    items: dict[int, str] = {}
    owners: dict[int, str] = {}
    unsaid = []
    for item_id, kind, title, creator, site, description, measured in rows:
        owners[item_id] = name_key(owner_of(kind, creator, site) or "")
        found = of_text({"title": title, "creator": creator, "site": site, "_description": description})
        if found:
            items[item_id] = found
        elif measured:
            unsaid.append(item_id)
    measured_words = of_words(conn, lang, unsaid)
    items.update(measured_words)
    by_owner = owners_subjects([(owner, items.get(i)) for i, owner in owners.items()])
    _TOLD[key] = (version, items, by_owner, measured_words)
    return items, by_owner


def of_measured(conn: Connection, lang: str) -> dict[int, str]:
    """The subjects told from an analysed item's words, where its title and maker say nothing (for the phone's ranking)."""
    _told(conn, lang)
    return _TOLD[(str(conn.engine.url), lang)][3]


def label(conn: Connection, lang: str, items: list[dict[str, Any]]) -> None:
    """Set each item's `subject` in place."""
    from app.services.catalog import name_key
    from app.services.taste import owner_of

    by_item, by_owner = _told(conn, lang)
    for item in items:
        item["subject"] = by_item.get(item["id"]) or by_owner.get(name_key(owner_of(item["type"], item.get("creator"), item.get("site")) or ""))


def forget() -> None:
    _LEMMAS.clear()
    _TOLD.clear()
