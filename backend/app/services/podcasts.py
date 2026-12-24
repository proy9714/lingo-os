"""Podcasts: find shows in your language, follow them, and get their episodes suggested at your level.

  find       the Apple Podcasts directory (its public search, no account) by name or topic, in your language's
             countries at once; with nothing typed, podcasts for learners mixed with ones made for native speakers
             (news, history, science, talk, comedy, stories: a few topics a day); or paste any show's RSS address
  follow     a show is a collection (kind 'podcast'); its feed is checked again at most every 12 hours
  episodes   each episode is a podcast_episode item: its audio stays at the publisher (played and downloaded from
             there, or through this computer), its artwork, length and publication date come with it
  level      an episode the publisher gives a transcript for (Podcasting 2.0 <podcast:transcript>: VTT, SRT or JSON)
             is measured like any captioned video; the others are estimated from the show's measured episodes, or from
             the level the show itself names ("B1", "for beginners"). With neither, only its place in the list is
             guessed (what you usually understand by ear) and the app says its level isn't measured. Whisper
             transcribes the best few each day, on its own, if transcription is turned on (Settings → Transcription)
  to try     shows you don't follow yet, at your level, each with an episode: podcast_suggestions.py

Personal data stays local: searches send only the words you typed (and a country) to Apple's directory.
"""

from __future__ import annotations

import json
import re
from datetime import timedelta
from email.utils import parsedate_to_datetime
from functools import lru_cache
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx
from sqlalchemy import Connection, Engine, text

from app.config import AppConfig
from app.ingest import feeds
from app.ingest.subtitles import Cue, parse_podcast_json, parse_srt, parse_vtt
from app.languages.detect import looks_like
from app.services import calibration, content
from app.services.pacing import writing
from app.timeutil import from_iso, to_iso, utc_now

SEARCH_URL = "https://itunes.apple.com/search"
REFRESH_HOURS = 12
TRANSCRIPT_EPISODES = 40  # the newest episodes get their publisher's transcript fetched; older ones are estimated
MIN_MINUTES, MAX_MINUTES = 2, 300
MAX_AUDIO_BYTES = 400 * 1024 * 1024
# Apple's directory is searched per country: the main ones for each language
COUNTRIES = {
    "de": ("de", "at", "ch"), "es": ("es", "mx", "ar"), "fr": ("fr", "ca", "be"), "it": ("it",), "ro": ("ro", "md"), "pt": ("br", "pt"),
    "ru": ("ru",), "ja": ("jp",), "ko": ("kr",), "zh": ("tw", "hk", "cn"), "hi": ("in",), "bn": ("in", "bd"), "ar": ("eg", "sa", "ae"),
}
LEARNER_QUERIES = {
    "de": "Deutsch lernen", "es": "español para extranjeros", "fr": "français facile", "it": "italiano per stranieri", "ro": "limba română pentru străini",
    "pt": "português para estrangeiros", "ru": "русский язык для иностранцев", "ja": "日本語 学習者", "ko": "한국어 학습",
    "zh": "中文 学习", "hi": "हिंदी सीखें", "bn": "বাংলা শিখুন", "ar": "تعلم العربية",
}

# Most shows for learners say what they teach in English and are listed in the US directory
LEARNER_ENGLISH = {
    "de": "german", "es": "spanish", "fr": "french", "it": "italian", "ro": "romanian", "pt": "portuguese", "ru": "russian", "ja": "japanese",
    "ko": "korean", "zh": "chinese", "hi": "hindi", "bn": "bengali", "ar": "arabic",
}
LEARNER_ASKS = ("learn {}", "slow {}")
BROWSE_LIMIT = 60  # asked for when browsing, so there's something left once the first ones are known
STOPPED_DAYS = 120  # a show with nothing new for this long comes after the others
WORD_LISTS = r"while you sleep|pendant ton sommeil|mientras duermes|im schlaf|자면서|\b\d{3,}\+? (?:words|phrases|verbs)"  # lists of words, not listening


class PodcastError(Exception):
    pass


# ------------------------------------------------------------------ finding shows


# With no search typed, the directory is browsed for podcasts made for native speakers too, a few topics a day.
NATIVE_QUERIES = {
    "de": ("Nachrichten", "Geschichte", "Wissenschaft", "Gespräch", "Comedy", "Hörspiel"),
    "es": ("noticias", "historia", "ciencia", "entrevistas", "humor", "cuentos"),
    "fr": ("actualités", "histoire", "science", "entretiens", "humour", "fiction"),
    "it": ("notizie", "storia", "scienza", "interviste", "comicità", "racconti"),
    "ro": ("știri", "istorie", "știință", "interviuri", "umor", "povești"),
    "pt": ("notícias", "história", "ciência", "entrevistas", "humor", "histórias"),
    "ru": ("новости", "история", "наука", "интервью", "юмор", "аудиокниги"),
    "ja": ("ニュース", "歴史", "科学", "対談", "お笑い", "朗読"),
    "ko": ("뉴스", "역사", "과학", "인터뷰", "코미디", "오디오북"),
    "zh": ("新闻", "历史", "科学", "访谈", "脱口秀", "故事"),
    "hi": ("समाचार", "इतिहास", "विज्ञान", "बातचीत", "कॉमेडी", "कहानियाँ"),
    "bn": ("খবর", "ইতিহাস", "বিজ্ঞান", "আলাপ", "কমেডি", "গল্প"),
    "ar": ("أخبار", "تاريخ", "علوم", "حوارات", "كوميديا", "قصص"),
}
# what each of those topics is, in the same order for every language (the taste model's format names)
NATIVE_FORMATS = ("news", "history", "science", "interview", "comedy", "story")
NATIVE_PER_DAY = 4  # topics browsed per day (Apple's directory allows only so many requests a minute)
BROWSE_TASTE = 1.5  # how strongly a format you finish pulls its topic into the day's browse: a weight of e^(1.5 × affinity)
BROWSE_CACHE_SECONDS, SEARCH_CACHE_SECONDS = 6 * 3600, 600
_FOUND: dict[tuple[str, str], tuple[float, list[dict[str, Any]]]] = {}


def _directory(http: Any, term: str, country: str, limit: int) -> list[dict[str, Any]]:
    try:
        response = http.get(
            SEARCH_URL, params={"media": "podcast", "term": term, "country": country, "limit": limit},
            headers={"User-Agent": feeds.USER_AGENT}, timeout=15,
        )
        return response.json().get("results", []) if response.status_code == 200 else []
    except (httpx.HTTPError, ValueError):
        return []  # one country or topic not answering leaves the others


def _living(shows: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Each show once, those that still publish first; the directory says when each last did."""
    before = to_iso(utc_now() - timedelta(days=STOPPED_DAYS))
    once: dict[Any, dict[str, Any]] = {}
    for show in shows:
        once.setdefault(show.get("feedUrl"), show)  # one that several countries list takes one turn
    return sorted(once.values(), key=lambda r: (_published(r.get("releaseDate")) or "9") < before)


def _round_robin(lists: list[list[Any]]) -> list[Any]:
    out: list[Any] = []
    for n in range(max((len(x) for x in lists), default=0)):
        out += [x[n] for x in lists if n < len(x)]
    return out


def _alternate(a: list[Any], b: list[Any]) -> list[Any]:
    return _round_robin([a, b])


def _browse_topics(natives: tuple[str, ...], day: int, formats: dict[str, float] | None) -> list[str]:
    """The day's native topics to browse. Without taste, a plain rotation; with it (`formats`: what the taste model
    learned you finish), a weighted draw for the day, so topics you like come up on more days and the rest still do."""
    import math
    import random

    count = min(NATIVE_PER_DAY, len(natives))
    if not formats or not any(abs(v) >= 0.05 for v in formats.values()):
        return [natives[(day + n) % len(natives)] for n in range(count)]
    rng = random.Random(day)
    keyed = []
    for n, topic in enumerate(natives):
        fmt = NATIVE_FORMATS[n] if n < len(NATIVE_FORMATS) else None
        weight = math.exp(BROWSE_TASTE * formats.get(fmt, 0.0)) if fmt else 1.0
        keyed.append((rng.random() ** (1.0 / weight), n, topic))  # a weighted shuffle (Efraimidis–Spirakis)
    return [topic for _, _, topic in sorted(keyed, reverse=True)[:count]]


def search(lang: str, query: str | None, limit: int = 20, http: Any = httpx, formats: dict[str, float] | None = None) -> list[dict[str, Any]]:
    """Shows matching `query`, from your language's countries at once. With no query: podcasts for learners and,
    mixed in turn with them, podcasts made for native speakers on a few topics (news, history, science, talk …),
    leaning toward the kinds you finish when `formats` gives them."""
    import time
    from concurrent.futures import ThreadPoolExecutor
    from datetime import date

    from app.services import variety

    typed = (query or "").strip()
    countries = COUNTRIES.get(lang, ("us",))
    learner_term = LEARNER_QUERIES.get(lang, "podcast")
    if typed:
        asks = [(typed, country, None) for country in countries]
    else:
        natives = NATIVE_QUERIES.get(lang, ())
        day = date.today().toordinal()
        topics = _browse_topics(natives, day, formats) if natives else []
        asks = [(learner_term, country, "learner") for country in countries]
        asks += [(ask.format(LEARNER_ENGLISH[lang]), "us", "learner") for ask in LEARNER_ASKS if lang in LEARNER_ENGLISH]
        asks += [(t, countries[0], t) for t in topics]
    key = (lang, typed.casefold())
    cached = _FOUND.get(key)
    if cached and time.monotonic() - cached[0] < (SEARCH_CACHE_SECONDS if typed else BROWSE_CACHE_SECONDS) and http is httpx:
        return cached[1][:limit]
    with ThreadPoolExecutor(max_workers=min(8, len(asks)), thread_name_prefix="podcast-search") as pool:
        answers = list(pool.map(lambda ask: _directory(http, ask[0], ask[1], limit if typed else max(limit, BROWSE_LIMIT)), asks))
    # one list per topic; shows for learners and shows for native speakers then take turns (the native topics in
    # rotation), so neither kind fills the screen and nothing found is dropped
    if not typed:
        learner = _round_robin([[r for r in results if not re.search(WORD_LISTS, r.get("collectionName") or "", re.I)]
                                for (_t, _c, topic), results in zip(asks, answers) if topic == "learner"])
        rest = [(ask, results) for ask, results in zip(asks, answers) if ask[2] != "learner"]
        asks, answers = [("", "", "learner"), *(ask for ask, _ in rest)], [_living(learner), *(_living(results) for _, results in rest)]
    lists: dict[str | None, list[dict[str, Any]]] = {}
    for (_term, _country, topic), results in zip(asks, answers):
        lists.setdefault(topic, []).extend(results)
    native = _round_robin([results for topic, results in lists.items() if topic not in ("learner", None)])
    ordered = [(r, "learner") for r in lists.get("learner", [])] if not typed else [(r, None) for r in lists.get(None, [])]
    ordered = _alternate(ordered, [(r, "native") for r in native])
    found: dict[str, dict[str, Any]] = {}
    for r, kind in ordered:
        feed = r.get("feedUrl")
        if not feed or feed in found:
            continue
        title = r.get("collectionName") or r.get("trackName") or "Podcast"
        audience = kind or variety.classify({"type": "podcast_episode", "title": title, "creator": r.get("artistName")})[0]
        found[feed] = {
            "title": title,
            "author": r.get("artistName"),
            "feed_url": feed,
            "image": r.get("artworkUrl600") or r.get("artworkUrl100"),
            "genre": r.get("primaryGenreName"),
            "episodes": r.get("trackCount"),
            "audience": audience,
        }
    out = list(found.values())
    if http is httpx and out:
        _FOUND[key] = (time.monotonic(), out)
    return out[:limit]


# ------------------------------------------------------------------ following shows


def _valid_feed_url(url: str) -> str:
    parsed = urlparse(url.strip())
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise PodcastError("that isn't a feed address (it should start with https://)")
    return url.strip()


def subscribe(conn: Connection, lang: str, feed_url: str, fetch=feeds.fetch_text) -> dict[str, Any]:  # noqa: ANN001
    """Follow a show by its RSS address: read its feed and add its newest episodes."""
    feed_url = _valid_feed_url(feed_url)
    existing = conn.execute(
        text("SELECT id FROM collections WHERE language_code = :l AND kind = 'podcast' AND source_url = :u"), {"l": lang, "u": feed_url}
    ).scalar()
    show = feeds.parse_podcast(fetch(feed_url))
    fetch = _transcripts_ahead(lang, show.episodes[:TRANSCRIPT_EPISODES], fetch)  # nothing is downloaded while writing
    meta = json.dumps({"image": show.image, "description": show.description, "link": show.link, "feed_language": show.language})
    if existing:
        conn.execute(text("UPDATE collections SET subscribed = 1, metadata_json = :m WHERE id = :id"), {"m": meta, "id": existing})
        collection_id = existing
    else:
        collection_id = conn.execute(
            text(
                "INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) "
                "VALUES (:l, 'podcast', :t, :a, :u, 1, :m)"
            ),
            {"l": lang, "t": show.title, "a": show.author, "u": feed_url, "m": meta},
        ).lastrowid
    added = _store_episodes(conn, lang, collection_id, show, origin="user_added", fetch=fetch)
    _mark_fetched(conn, collection_id)
    return {"collection_id": collection_id, "title": show.title, "added": added, **show_of(conn, collection_id)}


def unsubscribe(conn: Connection, collection_id: int) -> bool:
    """Stop following a show. Episodes you listened to stay; ones you never opened are removed."""
    found = conn.execute(text("UPDATE collections SET subscribed = 0 WHERE id = :id AND kind = 'podcast'"), {"id": collection_id}).rowcount
    conn.execute(
        text(
            "DELETE FROM content_items WHERE collection_id = :id AND type = 'podcast_episode' AND last_opened_at IS NULL "
            "AND json_extract(metadata_json, '$.saved_at') IS NULL "
            "AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)"
        ),
        {"id": collection_id},
    )
    return bool(found)


def _mark_fetched(conn: Connection, collection_id: int) -> None:
    conn.execute(
        text("UPDATE collections SET metadata_json = json_set(metadata_json, '$.fetched_at', :t) WHERE id = :id"),
        {"t": to_iso(utc_now()), "id": collection_id},
    )


def refresh(engine: Engine, lang: str, *, force: bool = False, fetch=feeds.fetch_text) -> dict[str, Any]:  # noqa: ANN001
    """Check followed shows for new episodes (each at most every 12 hours unless forced).

    Everything is downloaded before a show's episodes are stored, in one short write per show: a slow feed would
    otherwise hold the database's write lock while the rest of the app waits for it."""
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT id, source_url, json_extract(metadata_json, '$.fetched_at') FROM collections "
                "WHERE language_code = :l AND kind = 'podcast' AND subscribed = 1"
            ),
            {"l": lang},
        ).all()
    added, errors = 0, []
    for collection_id, url, fetched in rows:
        if not force and fetched and (utc_now() - from_iso(fetched)).total_seconds() < REFRESH_HOURS * 3600:
            continue
        try:
            show = feeds.parse_podcast(fetch(url))
        except feeds.FeedError as exc:
            errors.append(str(exc))
            continue
        with engine.connect() as conn:
            new = [ep for ep in show.episodes[:TRANSCRIPT_EPISODES] if _episode_key(conn, collection_id, ep.guid)]
        ready = _transcripts_ahead(lang, new, fetch)
        with writing(engine) as conn:
            added += _store_episodes(conn, lang, collection_id, show, origin="scraper", fetch=ready)
            _mark_fetched(conn, collection_id)
    return {"added": added, "errors": errors}


def _transcripts_ahead(lang: str, episodes: list[feeds.Episode], fetch):  # noqa: ANN001, ANN202
    """The publisher transcripts of these episodes, downloaded and analysed now; returns a `fetch` that only hands
    them out, for use inside a write."""
    got: dict[str, str] = {}
    for ep in episodes:
        for url, kind in _subtitle_urls(ep):
            try:
                got[url] = fetch(url)
            except feeds.FeedError:
                continue
            cues = _cues(got[url], url, kind)
            if len(cues) >= 5:
                content.prepare_analysis(lang, [c.text for c in cues])
                break  # the first usable one is the one stored

    def ready(url: str) -> str:
        if url not in got:
            raise feeds.FeedError(f"not downloaded: {url}")
        return got[url]

    return ready


def _subtitle_urls(ep: feeds.Episode) -> list[tuple[str, str]]:
    return [
        (url, kind) for url, kind in ep.transcripts
        if any(k in kind or url.lower().endswith("." + k) for k in ("vtt", "srt", "subrip", "json"))
    ]


def _cues(raw: str, url: str, kind: str) -> list[Cue]:
    if raw.lstrip("\ufeff \r\n\t")[:1] in ("{", "["):
        return parse_podcast_json(raw)
    return parse_vtt(raw) if "vtt" in kind or url.lower().endswith(".vtt") else parse_srt(raw)


def _published(value: str | None) -> str | None:
    if not value:
        return None
    try:
        return to_iso(parsedate_to_datetime(value))
    except (TypeError, ValueError):
        try:
            return to_iso(from_iso(value))
        except ValueError:
            return None


def episode_id(feed_url: str, guid: str) -> str:
    """The name an episode is stored under, the same on every device (it is its global id: docs/SYNC.md). A guid made to
    be unique (an address, a long id) is used as it is. A short one ("1", "ep-2": feeds that number their episodes, which
    collide between shows) gets the show's feed address in front."""
    return guid if len(guid) >= 16 or "://" in guid else f"{feed_url}#{guid}"


def _episode_key(conn: Connection, collection_id: int, guid: str) -> str | None:
    """The external_id to store an episode under, or None when this show has it already (also under the names older
    versions gave it: the bare guid, "<show id>:<guid>", or the phone's "<show gid>:<guid>")."""
    feed_url, gid = conn.execute(text("SELECT source_url, gid FROM collections WHERE id = :c"), {"c": collection_id}).one()
    feed_url = feed_url or ""
    key = episode_id(feed_url, guid)
    had = conn.execute(
        text(
            "SELECT 1 FROM content_items WHERE source = 'podcast' AND collection_id = :c "
            "AND external_id IN (:k, :g, :old, :phone)"
        ),
        {"c": collection_id, "k": key, "g": guid, "old": f"{collection_id}:{guid}", "phone": f"{gid or ''}:{guid}"},
    ).first()
    if had:
        return None
    if not conn.execute(text("SELECT 1 FROM content_items WHERE source = 'podcast' AND external_id = :k"), {"k": key}).first():
        return key
    # the same long guid in another feed (a show published twice): this feed's copy carries its address
    scoped = f"{feed_url}#{guid}"
    taken = conn.execute(text("SELECT 1 FROM content_items WHERE source = 'podcast' AND external_id = :k"), {"k": scoped}).first()
    return None if taken or scoped == key else scoped


def _store_episodes(conn: Connection, lang: str, collection_id: int, show: feeds.Podcast, *, origin: str, fetch) -> int:  # noqa: ANN001
    """Every episode in the feed (newest first), skipping ones already stored for this show."""
    added = 0
    for index, ep in enumerate(show.episodes):
        if ep.duration_sec and not (MIN_MINUTES * 60 <= ep.duration_sec <= MAX_MINUTES * 60):
            continue
        key = _episode_key(conn, collection_id, ep.guid)
        if key is None:
            continue
        meta = {
            "enclosure_url": ep.audio_url, "enclosure_type": ep.audio_type, "enclosure_bytes": ep.audio_bytes,
            "image": ep.image, "description": ep.description, "link": ep.link,
            "transcript_urls": [u for u, _ in ep.transcripts],
        }
        result = conn.execute(
            text(
                "INSERT OR IGNORE INTO content_items (language_code, type, title, creator, collection_id, collection_index, origin, "
                "source, source_url, external_id, duration_sec, published_at, status, metadata_json, analysis_status) "
                "VALUES (:l, 'podcast_episode', :t, :c, :coll, :n, :o, 'podcast', :url, :guid, :d, :p, :s, :m, 'pending')"
            ),
            {
                "l": lang, "t": ep.title, "c": show.title, "coll": collection_id, "n": ep.number, "o": origin,
                "url": ep.link or ep.audio_url, "guid": key, "d": ep.duration_sec, "p": _published(ep.published),
                "s": "library" if origin == "user_added" else "candidate", "m": json.dumps(meta),
            },
        )
        if not result.rowcount:
            continue
        added += 1
        item_id = result.lastrowid
        if index < TRANSCRIPT_EPISODES:
            _publisher_transcript(conn, lang, item_id, ep, fetch)
    if added:  # once every transcript is in: older episodes too, as a new one measured says more of the show
        estimate_show(conn, lang, collection_id)
    return added


def _publisher_transcript(conn: Connection, lang: str, item_id: int, ep: feeds.Episode, fetch) -> bool:  # noqa: ANN001
    """Use the transcript the publisher offers, when it's subtitles (VTT or SRT): the episode is then measured."""
    for url, kind in _subtitle_urls(ep):
        try:
            raw = fetch(url)
        except feeds.FeedError:
            continue
        cues = _cues(raw, url, kind)
        if len(cues) < 5 or not looks_like(lang, " ".join(c.text for c in cues[:200])):
            continue  # nothing much, or a translation: its level would be another language's
        try:
            content.save_transcript(conn, item_id, lang, "manual", "vtt" if "vtt" in kind else "srt", cues)
            content.set_metadata(conn, item_id, captions="publisher")
            content.analyze_item(conn, item_id)
            return True
        except content.ContentError:
            continue
    return False


# ------------------------------------------------------------------ level


LEVELS = ("A1", "A2", "B1", "B2", "C1", "C2")
# how a show says who it's for, besides naming the level itself (matched like variety.py's words)
LEVEL_WORDS: dict[str, tuple[str, ...]] = {
    "absolute beginner": ("A1",), "superbeginner": ("A1",), "beginner": ("A1", "A2"), "anfänger": ("A1", "A2"), "principiante": ("A1", "A2"),
    "débutant": ("A1", "A2"), "iniciante": ("A1", "A2"), "начинающ": ("A1", "A2"), "începător": ("A1", "A2"), "初級": ("A1", "A2"),
    "初级": ("A1", "A2"), "入門": ("A1",), "入门": ("A1",), "초급": ("A1", "A2"), "intermediate": ("B1", "B2"), "mittelstufe": ("B1", "B2"),
    "intermedi": ("B1", "B2"), "intermédiaire": ("B1", "B2"), "intermediár": ("B1", "B2"), "中級": ("B1", "B2"), "中级": ("B1", "B2"),
    "중급": ("B1", "B2"), "advanced": ("C1",), "fortgeschritten": ("B2", "C1"), "avanzad": ("C1",), "avanzat": ("C1",), "avancé": ("C1",),
    "avançad": ("C1",), "продвинут": ("C1",), "上級": ("C1",), "高级": ("C1",), "고급": ("C1",),
}
JLPT = {"5": "A1", "4": "A2", "3": "B1", "2": "B2", "1": "C1"}
HSK = {"1": "A1", "2": "A1", "3": "A2", "4": "B1", "5": "B2", "6": "C1"}
# Where a show's named level puts its coverage, from two levels above yours to two below (added to your ideal).
LEVEL_OFFSETS = (-0.16, -0.06, 0.0, 0.055, 0.07)
_CEFR = re.compile(r"(?<![a-z0-9])([abc][12])(?![a-z0-9])")
_JLPT = re.compile(r"(?<![a-z0-9])n([1-5])(?![a-z0-9])")
_HSK = re.compile(r"(?<![a-z0-9])hsk ?([1-6])(?![0-9])")


@lru_cache(maxsize=1)
def _level_words() -> list[tuple[Any, tuple[str, ...]]]:
    from app.services import variety

    return [(variety._Words((word,)), levels) for word, levels in LEVEL_WORDS.items()]


@lru_cache(maxsize=4096)  # a show's own title and description, once for each of its episodes
def _levels_in(lang: str, words: str) -> tuple[str, ...]:
    low = words.casefold()
    found = {m.upper() for m in _CEFR.findall(low)}
    if not found and lang == "ja":
        found = {JLPT[m] for m in _JLPT.findall(low)}
    if not found and lang == "zh":
        found = {HSK[m] for m in _HSK.findall(low)}
    if not found:
        found = {level for word, levels in _level_words() if word.search(low) for level in levels}
    places = sorted(LEVELS.index(level) for level in found)
    if not places or places[-1] - places[0] > 2:  # "A1 to C1": for everyone, which says nothing
        return ()
    return LEVELS[places[0] : places[-1] + 1]


def named_level(lang: str, title: str, author: str | None = None, description: str | None = None, episode: str = "") -> tuple[str, ...]:
    """The level a show made for learners says it's for, as a range of CEFR levels: named in the episode's title, the
    show's, or its description, in that order. Empty when none is named: it isn't guessed."""
    from app.services import variety
    from app.services.catalog import LANGUAGE_WORDS

    about = _CEFR.sub(" ", f"{title} {author or ''} {(description or '')[:600]} ".casefold())
    if not variety._LEARNER.search(about) and not any(word in title.casefold() for word in LANGUAGE_WORDS.get(lang, ())):
        return ()  # "Radio B2": nothing says it's about learning, so that's no level
    return _levels_in(lang, episode) or _levels_in(lang, title) or _levels_in(lang, (description or "")[:600])


def level_offset(named: tuple[str, ...], yours: str | None) -> float | None:
    """How far a named level is from yours, as a difference in coverage; None when either isn't known."""
    if not named or (yours or "")[:2] not in LEVELS:
        return None
    you = LEVELS.index((yours or "")[:2])
    nearest = max(LEVELS.index(named[0]), min(LEVELS.index(named[-1]), you))
    return LEVEL_OFFSETS[max(-2, min(2, you - nearest)) + 2]


def level_label(named: tuple[str, ...]) -> str | None:
    return None if not named else named[0] if len(named) == 1 else f"{named[0]}–{named[-1]}"


def estimate_show(conn: Connection, lang: str, collection_id: int) -> int:
    """Estimate every episode of a show that isn't measured."""
    ids = conn.execute(
        text(
            "SELECT ci.id FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id "
            "WHERE ci.collection_id = :c AND ci.type = 'podcast_episode' AND COALESCE(cs.estimated, 1) = 1"
        ),
        {"c": collection_id},
    ).scalars().all()
    return estimate(conn, lang, list(ids))


def estimate(conn: Connection, lang: str, item_ids: list[int]) -> int:
    """An estimated level for episodes without a transcript: from the show's measured episodes, or the level the show
    names. With neither, what you usually understand by ear gives it a place in the list (level_from 'language'),
    which the app doesn't show as a level. Replaced by a measurement as soon as the episode has a transcript."""
    from app.engine.profile import get_profile

    lo, hi = calibration.window(conn, lang, "podcast_episode")
    ideal = (lo + hi) / 2
    yours = (get_profile(conn, lang) or {}).get("level")
    done = 0
    for item_id in item_ids:
        row = conn.execute(
            text(
                "SELECT ci.collection_id, ci.duration_sec, (SELECT AVG(cs.coverage) FROM content_items o JOIN content_scores cs "
                " ON cs.content_item_id = o.id WHERE o.collection_id = ci.collection_id AND cs.estimated = 0), "
                "(SELECT COUNT(*) FROM content_items o JOIN content_scores cs ON cs.content_item_id = o.id "
                " WHERE o.collection_id = ci.collection_id AND cs.estimated = 0), ci.title, c.title, c.creator, "
                "json_extract(c.metadata_json, '$.description'), ci.metadata_json "
                "FROM content_items ci LEFT JOIN collections c ON c.id = ci.collection_id WHERE ci.id = :i"
            ),
            {"i": item_id},
        ).first()
        if not row:
            continue
        _, duration, show_cov, measured, title, show, author, about, stored = row
        named = named_level(lang, show or "", author, about, title or "")
        offset = level_offset(named, yours)
        if measured:
            coverage = (measured * show_cov + (ideal - 0.02)) / (measured + 1)
            basis, source = ("channel3" if measured >= 3 else "channel1"), "show"
        elif offset is not None:
            coverage, basis, source = ideal + offset, "label", "label"
        else:
            coverage, basis, source = ideal - 0.02, "language", "language"  # an untested show: a little harder than ideal
        coverage = max(0.5, min(0.995, coverage))
        band, fit = calibration.band_and_fit(coverage, lo, hi)
        unknown = round(4.0 * (duration or 900) / 60, 1)
        conn.execute(
            text(
                "INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band, estimated) "
                "VALUES (:i, 0, :c, :e, :f, :b, 1) ON CONFLICT(content_item_id) DO UPDATE SET coverage = excluded.coverage, "
                "expected_unknown = excluded.expected_unknown, i1_score = excluded.i1_score, band = excluded.band "
                "WHERE content_scores.estimated = 1"
            ),
            {"i": item_id, "c": round(coverage, 4), "e": unknown, "f": fit, "b": band},
        )
        says = {"level_basis": basis, "level_from": source, **({"level_named": level_label(named)} if named else {})}
        meta = json.loads(stored or "{}")
        if any(meta.get(key) != value for key, value in says.items()):  # (each write is an entry in the change log)
            content.set_metadata(conn, item_id, **says)
        done += 1
    return done


# ------------------------------------------------------------------ shows and episodes


def show_of(conn: Connection, collection_id: int) -> dict[str, Any]:
    row = conn.execute(
        text(
            "SELECT c.id, c.title, c.creator, c.source_url, c.metadata_json, c.subscribed, "
            "(SELECT COUNT(*) FROM content_items e WHERE e.collection_id = c.id), "
            "(SELECT COUNT(*) FROM content_items e WHERE e.collection_id = c.id AND (e.status = 'finished' OR EXISTS "
            " (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = e.id))), "
            "(SELECT MAX(published_at) FROM content_items e WHERE e.collection_id = c.id) "
            "FROM collections c WHERE c.id = :id AND c.kind = 'podcast'"
        ),
        {"id": collection_id},
    ).first()
    if not row:
        raise PodcastError("no such show")
    meta = json.loads(row[4] or "{}")
    return {
        "id": row[0], "title": row[1], "author": row[2], "feed_url": row[3], "image": meta.get("image"),
        "description": meta.get("description"), "link": meta.get("link"), "subscribed": bool(row[5]), "episodes": row[6],
        "listened": row[7], "latest": row[8],
    }


def shows(conn: Connection, lang: str) -> list[dict[str, Any]]:
    ids = conn.execute(
        text("SELECT id FROM collections WHERE language_code = :l AND kind = 'podcast' AND subscribed = 1 ORDER BY title"), {"l": lang}
    ).scalars().all()
    return [show_of(conn, i) for i in ids]


def _shown(item: dict[str, Any]) -> dict[str, Any]:
    """An episode as the list shows it: a place in the list guessed without knowing anything isn't a level."""
    if item["estimated"] and (item.get("metadata") or {}).get("level_from") == "language":
        return {**item, "coverage": None, "expected_unknown": None, "band": None, "estimated": False}
    return item


def episodes(conn: Connection, collection_id: int, offset: int = 0, limit: int = 30) -> dict[str, Any]:
    rows = conn.execute(
        text(
            "SELECT ci.id FROM content_items ci WHERE ci.collection_id = :c AND ci.type = 'podcast_episode' "
            "ORDER BY COALESCE(ci.published_at, ci.added_at) DESC LIMIT :n OFFSET :o"
        ),
        {"c": collection_id, "n": limit, "o": offset},
    ).scalars().all()
    total = conn.execute(text("SELECT COUNT(*) FROM content_items WHERE collection_id = :c"), {"c": collection_id}).scalar() or 0
    items = [_shown(content.get_item(conn, i)) for i in rows]
    return {"show": show_of(conn, collection_id), "total": total, "items": items, "next_offset": offset + len(items) if offset + len(items) < total else None}


# ------------------------------------------------------------------ audio on this computer


SAFE = re.compile(r"[^A-Za-z0-9._-]")


def _audio_folder(cfg: AppConfig, item: dict[str, Any]) -> Path:
    return content.media_root(cfg) / item["language"] / content.PODCAST_AUDIO


def local_audio(cfg: AppConfig, conn: Connection, item: dict[str, Any]) -> Path | None:  # noqa: ARG001
    """The episode's audio if it was downloaded here already."""
    folder = _audio_folder(cfg, item)
    if not folder.is_dir():
        return None
    return next((p for p in folder.glob(f"{item['id']}.*") if p.is_file() and not p.name.endswith(".part")), None)


def ensure_local_audio(conn: Connection, cfg: AppConfig, item_id: int, http: Any = httpx) -> Path:
    """Download the episode's audio here (once), for offline downloads through the phone and for Whisper."""
    item = content.get_item(conn, item_id)
    if item["type"] != "podcast_episode":
        raise PodcastError("not a podcast episode")
    cached = local_audio(cfg, conn, item)
    if cached:
        return cached
    url = (item.get("metadata") or {}).get("enclosure_url")
    if not url:
        raise PodcastError("this episode has no audio file")
    folder = _audio_folder(cfg, item)
    folder.mkdir(parents=True, exist_ok=True)
    suffix = Path(urlparse(url).path).suffix.lower()
    suffix = suffix if suffix in {".mp3", ".m4a", ".aac", ".ogg", ".opus", ".wav"} else ".mp3"
    target = folder / SAFE.sub("_", f"{item_id}{suffix}")
    part = target.with_suffix(target.suffix + ".part")
    size = 0
    try:
        with http.stream("GET", url, headers={"User-Agent": feeds.USER_AGENT}, timeout=60, follow_redirects=True) as response:
            if response.status_code != 200:
                raise PodcastError(f"the publisher answered {response.status_code}")
            with part.open("wb") as out:
                for chunk in response.iter_bytes(1 << 16):
                    size += len(chunk)
                    if size > MAX_AUDIO_BYTES:
                        raise PodcastError("this episode's audio is too large to keep")
                    out.write(chunk)
    except httpx.HTTPError as exc:
        part.unlink(missing_ok=True)
        raise PodcastError(f"couldn't download the episode: {exc}") from exc
    except PodcastError:
        part.unlink(missing_ok=True)
        raise
    part.replace(target)
    return target


def to_transcribe(conn: Connection, lang: str, limit: int = 2, order: list[int] | None = None) -> list[int]:
    """The episodes still without a transcript (their level only estimated) that Whisper measures first: in the order
    of your own Listen list when `order` gives it (item ids, best first: what you're most likely to play), else by how
    well their estimated level fits. Episodes not on your list come after the ones that are."""
    from app.services.history import SEEN_SQL

    if limit <= 0:
        return []
    rows = conn.execute(
        text(
            "SELECT ci.id FROM content_items ci JOIN content_scores cs ON cs.content_item_id = ci.id "
            "WHERE ci.language_code = :l AND ci.type = 'podcast_episode' AND cs.estimated = 1 "
            f"AND ci.status NOT IN ('dismissed', 'archived', 'finished') AND NOT {SEEN_SQL} "
            "AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'transcribe' AND json_extract(j.payload_json, '$.item_id') = ci.id) "
            "ORDER BY cs.i1_score DESC, ci.published_at DESC"
        ),
        {"l": lang},
    ).scalars().all()
    rows = list(rows)
    if order:
        position = {item_id: n for n, item_id in enumerate(order)}
        rows.sort(key=lambda item_id: position.get(item_id, len(position)))  # stable: the rest keep the fit order
    return rows[:limit]
