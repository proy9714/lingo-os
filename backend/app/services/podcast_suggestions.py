"""Shows to try: a few podcasts you don't follow yet, at your level, each with an episode to start with.

  find    the directory search behind Podcasts → Find shows (podcasts.search), with your level's name asked too
  leave   shows you follow or had before, ones you said aren't for you, and copies under another address
  level   each show's own feed is read: the publisher's transcript of a recent episode is measured, else the level the
          show names counts; with neither, none is given (and for a beginner only shows made for learners stay)
  vary    one show per author, kinds of show taking turns
  keep    the answer for three days; looking again sooner is only on asking

The phone does the same itself (frontend/src/local/podcast-extras.ts) with the same routes and shapes.
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from typing import Any

import httpx
from sqlalchemy import Connection, Engine, text

from app.db import settings_store
from app.engine.knowledge import knowledge_p
from app.engine.profile import get_profile
from app.engine.vocab_model import DEFAULT_K
from app.ingest import feeds
from app.languages import analyze
from app.languages.detect import looks_like
from app.services import calibration, content, podcasts
from app.services.annotate import best_rank
from app.services.catalog import name_key, other_language_title
from app.services.history import SEEN_SQL
from app.services.pacing import writing
from app.timeutil import from_iso, to_iso, utc_now

SHOWS = 5  # suggested at once
READ = 10  # shows whose feed is read to choose them
KEEP_DAYS = 3
RETRY_HOURS = 12  # after a search that found too little, or when most were said no to
FEW = 2
EPISODES = 3  # kept for each show, so there's another when you've heard the first
GOOD_MINUTES = (3, 45)  # an episode to try a show with
DISMISSED_KEPT = 300
OFF_LEVEL = ("too_hard", "too_easy")


def _found_key(lang: str) -> str:
    return f"daily.podcast_shows.{lang}"  # this device's own: each finds its own


def _dismissed_key(lang: str) -> str:
    return f"podcasts.dismissed.{lang}"


def text_level(conn: Connection, lang: str, lines: list[str]) -> dict[str, Any] | None:
    """How much of a text you probably know, without storing it. None when it can't be told."""
    tokens, _ = analyze(lang, "\n".join(content._sample(lines)[0]))
    counts: dict[tuple[str, str], int] = {}
    ranks: dict[tuple[str, str], int | None] = {}
    for token in tokens:
        if not token.learnable or token.pos == "PROPN":
            continue
        key = (token.lemma, token.reading)
        counts[key] = counts.get(key, 0) + 1
        if key not in ranks:
            ranks[key] = best_rank(lang, token.lemma, token.display, token.lookup_forms)
    if not counts or not any(ranks.values()):
        return None
    mine = {
        (lemma, reading): (status, p)
        for lemma, reading, status, p in conn.execute(
            text(
                "SELECT l.lemma, l.reading, w.status, w.p_known FROM user_words w JOIN lexemes l ON l.id = w.lexeme_id "
                "WHERE l.language_code = :l"
            ),
            {"l": lang},
        )
    }
    profile = get_profile(conn, lang) or {"r50": 800.0, "k": DEFAULT_K}
    total = max(sum(counts.values()), sum(1 for t in tokens if t.is_word))
    known = total - sum(counts.values()) + sum(
        n * knowledge_p(ranks[key], *mine.get(key, (None, None)), 0, profile["r50"], profile["k"]) for key, n in counts.items()
    )
    coverage = known / total
    band, _fit = calibration.band_and_fit(coverage, *calibration.window(conn, lang, "podcast_episode"))
    return {"coverage": round(coverage, 4), "band": band, "basis": "measured", "named": None}


def _choose(found: list[dict[str, Any]], lang: str, skip: set[str], names: set[str], count: int = READ,
            beginner: bool = False) -> list[dict[str, Any]]:
    """The shows worth reading: in the order found (learners' and native ones take turns), one per author, no genre
    more than its share."""
    out: list[dict[str, Any]] = []
    authors: set[str] = set()
    genres: dict[str, int] = {}
    for show in found:
        author = name_key(show["author"] or show["title"])
        genre = f"{show['audience']}:{show['genre'] or ''}"
        if show["feed_url"] in skip or name_key(show["title"]) in names or author in authors:
            continue
        if other_language_title(show["title"], lang) or genres.get(genre, 0) >= ((count if beginner else count // 2) if show["audience"] == "learner" else 2):
            continue
        authors.add(author)
        genres[genre] = genres.get(genre, 0) + 1
        out.append(show)
        if len(out) >= count:
            break
    return out


def _episodes_to_try(show: feeds.Podcast) -> list[feeds.Episode]:
    """A few recent episodes of a comfortable length, one with a transcript first."""
    lo, hi = GOOD_MINUTES
    recent = [e for e in show.episodes[:20] if not e.duration_sec or podcasts.MIN_MINUTES * 60 <= e.duration_sec <= podcasts.MAX_MINUTES * 60]
    good = [e for e in recent if not e.duration_sec or lo * 60 <= e.duration_sec <= hi * 60] or recent
    return sorted(good[:8], key=lambda e: not podcasts._subtitle_urls(e))[:EPISODES]


def _read(lang: str, found: dict[str, Any], fetch) -> dict[str, Any] | None:  # noqa: ANN001
    """A show's feed and the transcript of the episode to try, downloaded: nothing here touches the database."""
    try:
        show = feeds.parse_podcast(fetch(found["feed_url"]))
    except feeds.FeedError:
        return None
    spoken = (show.language or "").lower().replace("_", "-").split("-")[0]
    if spoken and spoken != lang and spoken != "en":  # (many feeds for learners say "en")
        return None
    episodes = _episodes_to_try(show)
    if not episodes:
        return None
    lines: list[str] = []
    for url, kind in podcasts._subtitle_urls(episodes[0]):
        try:
            cues = podcasts._cues(fetch(url), url, kind)
        except (feeds.FeedError, ValueError):
            continue
        if len(cues) >= 5:
            lines = [c.text for c in cues]
            break
    if lines and not looks_like(lang, " ".join(lines[:200])):
        lines = []
    if spoken == "en" and not lines and found["audience"] != "learner":
        return None  # in English, as far as anyone can tell
    return {"found": found, "show": show, "episodes": episodes, "lines": lines}


def _level(conn: Connection, lang: str, got: dict[str, Any], yours: str | None) -> dict[str, Any] | None:
    if got["lines"]:
        measured = text_level(conn, lang, got["lines"])
        if measured:
            return measured
    show: feeds.Podcast = got["show"]
    named = podcasts.named_level(lang, show.title, show.author, show.description)
    offset = podcasts.level_offset(named, yours)
    if not named:
        return None
    if offset is None:
        return {"coverage": None, "band": None, "basis": "label", "named": podcasts.level_label(named)}
    lo, hi = calibration.window(conn, lang, "podcast_episode")
    band, _fit = calibration.band_and_fit(max(0.5, min(0.995, (lo + hi) / 2 + offset)), lo, hi)
    return {"coverage": None, "band": band, "basis": "label", "named": podcasts.level_label(named)}


def _order(shows: list[dict[str, Any]], count: int = SHOWS) -> list[dict[str, Any]]:
    """The best known to fit first, but never two of a kind in a row while others wait."""
    def fit(show: dict[str, Any]) -> int:
        level = show["level"]
        if not level or not level["band"]:
            return 2
        return (0 if level["basis"] == "measured" else 1) + (2 if level["band"] == "stretch" else 0)

    waiting = sorted(shows, key=fit)  # stable: as found
    out: list[dict[str, Any]] = []
    while waiting and len(out) < count:
        last = (out[-1]["audience"], out[-1]["genre"]) if out else None
        n = next((i for i, s in enumerate(waiting) if (s["audience"], s["genre"]) != last), 0)
        out.append(waiting.pop(n))
    return out


def find(engine: Engine, lang: str, *, force: bool = False, fetch=feeds.fetch_text, http: Any = httpx, formats: dict[str, float] | None = None) -> dict[str, Any]:  # noqa: ANN001
    """Look for shows to try, when it's time to (or `force`), and keep them. Nothing is downloaded during a write."""
    with engine.connect() as conn:
        state = current(conn, lang)
        if not (state["due"] or force):
            return state
        yours = ((get_profile(conn, lang) or {}).get("level") or "")[:2] or None
        had = conn.execute(
            text("SELECT source_url, title FROM collections WHERE language_code = :l AND kind = 'podcast'"), {"l": lang}
        ).all()
        dismissed = set(settings_store.get(conn, _dismissed_key(lang), []))
        # on asking again, others than the ones shown now
        shown = {s["feed_url"] for s in state["shows"]} if force else set()
    found = podcasts.search(lang, "", limit=40, http=http, formats=formats)
    if yours:
        found = podcasts._round_robin([found, podcasts.search(lang, f"{podcasts.LEARNER_QUERIES.get(lang, 'podcast')} {yours}", limit=10, http=http)])
    if not found:
        raise podcasts.PodcastError("The podcast directory couldn't be reached. Try again in a moment.")
    beginner = yours in ("A1", "A2")
    if beginner:
        found.sort(key=lambda s: s["audience"] != "learner")
    chosen = _choose(found, lang, {u for u, _ in had} | dismissed | shown, {name_key(t) for _, t in had}, beginner=beginner)
    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="podcast-shows") as pool:
        read = [r for r in pool.map(lambda s: _read(lang, s, fetch), chosen) if r]
    shows = []
    with engine.connect() as conn:
        for got in read:
            level = _level(conn, lang, got, yours)
            if level and level["band"] in OFF_LEVEL:
                continue
            if beginner and not level and got["found"]["audience"] != "learner":
                continue
            show: feeds.Podcast = got["show"]
            shows.append({
                **got["found"], "level": level, "show": {**asdict(show), "episodes": []}, "tries": [asdict(e) for e in got["episodes"]],
            })
    shows = _order(shows)
    with writing(engine) as conn:
        if shows or not state["shows"]:
            settings_store.put(conn, _found_key(lang), {"at": to_iso(utc_now()), "shows": shows})
        else:  # nothing new: the ones shown stay, and it isn't looked for again at once
            settings_store.put(conn, _found_key(lang), {**settings_store.get(conn, _found_key(lang), {}), "at": to_iso(utc_now())})
        return current(conn, lang)


def current(conn: Connection, lang: str) -> dict[str, Any]:
    """The shows to try as kept, without what you've followed, turned down or heard since. `due`: time to look again."""
    kept = settings_store.get(conn, _found_key(lang), {}) or {}
    skip = set(settings_store.get(conn, _dismissed_key(lang), []))
    skip |= {
        url for (url,) in conn.execute(
            text("SELECT source_url FROM collections WHERE language_code = :l AND kind = 'podcast' AND subscribed = 1"), {"l": lang}
        )
    }
    shows = []
    for show in kept.get("shows", []):
        if show["feed_url"] in skip:
            continue
        episode = next((e for e in show["tries"] if not _heard(conn, show["feed_url"], e["guid"])), None)
        if episode is None:
            continue
        level = show["level"]
        if level and level["basis"] == "measured" and episode is not show["tries"][0]:
            level = None  # it was the other episode that was measured
        shows.append({
            **{k: show[k] for k in ("title", "author", "feed_url", "image", "genre", "episodes", "audience")}, "level": level,
            "episode": {k: episode[k] for k in ("guid", "title", "published", "duration_sec", "image")},
        })
    age = (utc_now() - from_iso(kept["at"])).total_seconds() / 3600 if kept.get("at") else None
    due = age is None or age > KEEP_DAYS * 24 or (len(shows) < FEW and age > RETRY_HOURS)
    return {"shows": shows, "searched_at": kept.get("at"), "due": due, "waiting_for_wifi": False}


def _item_of(conn: Connection, feed_url: str, guid: str) -> int | None:
    return conn.execute(
        text("SELECT id FROM content_items WHERE source = 'podcast' AND external_id IN (:k, :s) LIMIT 1"),
        {"k": podcasts.episode_id(feed_url, guid), "s": f"{feed_url}#{guid}"},
    ).scalar()


def _heard(conn: Connection, feed_url: str, guid: str) -> bool:
    item = _item_of(conn, feed_url, guid)
    return item is not None and bool(conn.execute(text(f"SELECT {SEEN_SQL} FROM content_items ci WHERE ci.id = :i"), {"i": item}).scalar())


def dismiss(conn: Connection, lang: str, feed_url: str, dismissed: bool = True) -> dict[str, Any]:
    """A show that isn't for you: never suggested again (or take that back)."""
    urls = [u for u in settings_store.get(conn, _dismissed_key(lang), []) if u != feed_url]
    settings_store.put(conn, _dismissed_key(lang), ([*urls, feed_url] if dismissed else urls)[-DISMISSED_KEPT:])
    return current(conn, lang)


def try_episode(engine: Engine, lang: str, feed_url: str, guid: str, fetch=feeds.fetch_text) -> dict[str, Any]:  # noqa: ANN001
    """The suggested episode as an item of yours, to play and to count; its show isn't followed for it."""
    with engine.connect() as conn:
        kept = settings_store.get(conn, _found_key(lang), {}) or {}
        show = next((s for s in kept.get("shows", []) if s["feed_url"] == feed_url), None)
        tried = next((e for e in show["tries"] if e["guid"] == guid), None) if show else None
        if not show or not tried:
            raise podcasts.PodcastError("That suggestion has changed: open the page again.")
        existing = _item_of(conn, feed_url, guid)
        if existing is not None:
            return content.get_item(conn, existing)
    episode = feeds.Episode(**{**tried, "transcripts": [tuple(t) for t in tried["transcripts"]]})
    only = feeds.Podcast(**{**show["show"], "episodes": [episode]})
    ready = podcasts._transcripts_ahead(lang, [episode], fetch)
    with writing(engine) as conn:
        collection = conn.execute(
            text("SELECT id FROM collections WHERE language_code = :l AND kind = 'podcast' AND source_url = :u"), {"l": lang, "u": feed_url}
        ).scalar()
        if collection is None:
            meta = json.dumps({"image": only.image, "description": only.description, "link": only.link, "feed_language": only.language})
            collection = conn.execute(
                text(
                    "INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) "
                    "VALUES (:l, 'podcast', :t, :a, :u, 0, :m)"
                ),
                {"l": lang, "t": only.title, "a": only.author, "u": feed_url, "m": meta},
            ).lastrowid
        podcasts._store_episodes(conn, lang, collection, only, origin="user_added", fetch=ready)
        item = _item_of(conn, feed_url, guid)
        if item is None:
            raise podcasts.PodcastError("This episode couldn't be added.")
        return content.get_item(conn, item)
