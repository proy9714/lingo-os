"""New podcast episodes from shows you don't follow, so Listen fills by itself and a show that started yesterday can
turn up tomorrow. Once a day per language:

  look    single episodes of the last weeks about your topics and today's (Apple's directory, episode search), the
          country's chart, and shows made for learners
  choose  shows you don't follow, didn't turn down and haven't heard, one per author
  read    their own feeds; one off your level, or with nothing new lately, is left
  keep    a few recent episodes each, as suggestions (their show isn't followed); episodes nobody opens are forgotten
          after FRESH_DAYS
It also looks for new episodes of shows you listened to without following."""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from typing import Any

import httpx
from sqlalchemy import Connection, Engine, text

from app.db import settings_store
from app.engine.profile import get_profile
from app.ingest import feeds
from app.languages.detect import looks_like
from app.services import podcast_suggestions as suggested
from app.services import podcasts
from app.services.catalog import name_key, other_language_title
from app.services.pacing import writing
from app.timeutil import from_iso, to_iso, utc_now

EVERY_HOURS = 20
SHOWS_READ, SHOWS_KEPT = 10, 5
HEARD_SHOWS = 6
EPISODES = 2
FRESH_DAYS = 45
CHART = "https://itunes.apple.com/{country}/rss/toppodcasts/limit=50/json"
LOOKUP_URL = "https://itunes.apple.com/lookup"


def episode_search(query: str, country: str, limit: int = 50, http: Any = httpx) -> list[dict[str, Any]]:
    """Single episodes about something, from Apple's directory (no key). Raises httpx.HTTPError when it doesn't answer."""
    response = http.get(
        podcasts.SEARCH_URL, params={"media": "podcast", "entity": "podcastEpisode", "term": query, "country": country, "limit": limit},
        headers={"User-Agent": feeds.USER_AGENT}, timeout=15,
    )
    response.raise_for_status()
    out = []
    for r in response.json().get("results", []):
        if not (r.get("feedUrl") and r.get("episodeUrl") and r.get("trackName")):
            continue
        out.append({
            "feed_url": r["feedUrl"], "guid": r.get("episodeGuid") or r["episodeUrl"], "title": r["trackName"], "show": r.get("collectionName") or "",
            "author": r.get("artistName"), "published": podcasts._published(r.get("releaseDate")), "audio_url": r["episodeUrl"],
            "duration_sec": round(r["trackTimeMillis"] / 1000) if r.get("trackTimeMillis") else None,
            "image": r.get("artworkUrl600") or r.get("artworkUrl160"), "description": (r.get("description") or "")[:1000],
            "link": r.get("trackViewUrl"), "genre": next((g.get("name") for g in r.get("genres") or [] if isinstance(g, dict)), None),
        })
    return out


def chart(country: str, http: Any = httpx) -> list[dict[str, Any]]:
    """The shows a country listens to most now, with their feeds."""
    try:
        entries = http.get(CHART.format(country=country), headers={"User-Agent": feeds.USER_AGENT}, timeout=15).json()["feed"].get("entry") or []
        ids = [e["id"]["attributes"]["im:id"] for e in (entries if isinstance(entries, list) else [entries])]
        found = http.get(LOOKUP_URL, params={"id": ",".join(ids), "country": country}, headers={"User-Agent": feeds.USER_AGENT}, timeout=15).json()
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return []  # one place not answering leaves the others
    return [
        {"title": r.get("collectionName") or "", "author": r.get("artistName"), "feed_url": r["feedUrl"], "genre": r.get("primaryGenreName"),
         "image": r.get("artworkUrl600"), "episodes": r.get("trackCount"), "audience": "native"}
        for r in found.get("results", []) if r.get("feedUrl")
    ]


def _key(lang: str) -> str:
    return f"daily.podcast_finds.{lang}"


def due(conn: Connection, lang: str) -> bool:
    at = settings_store.get(conn, _key(lang))
    return not at or utc_now() - from_iso(at) > timedelta(hours=EVERY_HOURS)


def _shows_of(episodes: list[dict[str, Any]]) -> list[dict[str, Any]]:
    since = to_iso(utc_now() - timedelta(days=FRESH_DAYS))
    return [
        {"title": e["show"], "author": e["author"], "feed_url": e["feed_url"], "genre": e["genre"], "image": e["image"], "episodes": None, "audience": "native"}
        for e in episodes if e["published"] and e["published"] >= since
    ]


def explore(engine: Engine, lang: str, topics: list[str], *, force: bool = False, fetch=feeds.fetch_text, http: Any = httpx,  # noqa: ANN001
            formats: dict[str, float] | None = None) -> dict[str, Any]:
    """Add recent episodes of shows you don't follow. Nothing is downloaded during a write."""
    with engine.connect() as conn:
        if not (force or due(conn, lang)):
            return {"added": 0, "shows": []}
        yours = ((get_profile(conn, lang) or {}).get("level") or "")[:2] or None
        had = conn.execute(text("SELECT source_url, title FROM collections WHERE language_code = :l AND kind = 'podcast'"), {"l": lang}).all()
        dismissed = set(settings_store.get(conn, suggested._dismissed_key(lang), []))
        heard = conn.execute(
            text("SELECT c.id, c.source_url FROM collections c JOIN content_items ci ON ci.collection_id = c.id JOIN activity_sessions s "
                 "ON s.content_item_id = ci.id WHERE c.language_code = :l AND c.kind = 'podcast' AND c.subscribed = 0 "
                 "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' "
                 "GROUP BY c.id ORDER BY MAX(s.started_at) DESC LIMIT :n"), {"l": lang, "n": HEARD_SHOWS},
        ).all()
    country = podcasts.COUNTRIES.get(lang, ("us",))[0]
    lists = [podcasts.search(lang, "", limit=80, http=http, formats=formats)]
    for topic in dict.fromkeys(topics[:3]):
        try:
            lists.append(_shows_of(episode_search(topic, country, http=http)))
        except (httpx.HTTPError, ValueError):
            continue
    lists.append(chart(country, http))
    beginner = yours in ("A1", "A2")
    found = podcasts._round_robin(lists)
    if beginner:
        found.sort(key=lambda s: s["audience"] != "learner")
    chosen = suggested._choose(found, lang, {u for u, _ in had} | dismissed, {name_key(t) for _, t in had}, SHOWS_READ, beginner)

    def again(row: tuple[int, str]) -> tuple[int, feeds.Podcast] | None:
        try:
            return row[0], feeds.parse_podcast(fetch(row[1]))
        except feeds.FeedError:
            return None

    with ThreadPoolExecutor(max_workers=4, thread_name_prefix="podcast-finds") as pool:
        read = [r for r in pool.map(lambda s: suggested._read(lang, s, fetch), chosen) if r]
        updates = [u for u in pool.map(again, heard) if u]
    since = utc_now() - timedelta(days=FRESH_DAYS)
    keep: list[tuple[feeds.Podcast, dict[str, Any], Any]] = []
    with engine.connect() as conn:
        for got in read:
            level = suggested._level(conn, lang, got, yours)
            show: feeds.Podcast = got["show"]
            if (level and level["band"] in suggested.OFF_LEVEL) or (beginner and not level and got["found"]["audience"] != "learner"):
                continue
            if other_language_title(show.title, lang) or (
                not got["lines"] and got["found"]["audience"] != "learner"
                and not looks_like(lang, f"{show.description} {' . '.join(e.title for e in show.episodes[:10])}")
            ):
                continue
            recent = [e for e in show.episodes[:10] if (at := podcasts._published(e.published)) and from_iso(at) > since]
            show.episodes = sorted(recent, key=lambda e: e.guid != got["episodes"][0].guid)[:EPISODES]
            if show.episodes:
                keep.append((show, got["found"], podcasts._transcripts_ahead(lang, show.episodes, fetch)))
            if len(keep) >= SHOWS_KEPT:
                break
    added, names = 0, []
    for show, about, ready in keep:
        with writing(engine) as conn:
            meta = json.dumps({"image": show.image, "description": show.description, "link": show.link, "feed_language": show.language, "found": True})
            conn.execute(
                text("INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) SELECT :l, 'podcast', :t, :a, :u, 0, :m "
                     "WHERE NOT EXISTS (SELECT 1 FROM collections WHERE language_code = :l AND kind = 'podcast' AND source_url = :u)"),
                {"l": lang, "t": show.title, "a": show.author, "u": about["feed_url"], "m": meta},
            )
            collection = conn.execute(text("SELECT id FROM collections WHERE language_code = :l AND kind = 'podcast' AND source_url = :u"),
                                      {"l": lang, "u": about["feed_url"]}).scalar_one()
            added += podcasts._store_episodes(conn, lang, collection, show, origin="scraper", fetch=ready)
        names.append(show.title)
    for collection, show in updates:
        show.episodes = [e for e in show.episodes[:5] if (at := podcasts._published(e.published)) and from_iso(at) > since]
        ready = podcasts._transcripts_ahead(lang, show.episodes[:podcasts.TRANSCRIPT_EPISODES], fetch)
        with writing(engine) as conn:
            added += podcasts._store_episodes(conn, lang, collection, show, origin="scraper", fetch=ready)
    with writing(engine) as conn:
        settings_store.put(conn, _key(lang), to_iso(utc_now()))
        conn.execute(  # finds nobody opened make room for newer ones (theirs is news within weeks)
            text("DELETE FROM content_items WHERE language_code = :l AND type = 'podcast_episode' AND origin = 'scraper' AND status = 'candidate' "
                 "AND last_opened_at IS NULL AND added_at < :before AND json_extract(metadata_json, '$.saved_at') IS NULL "
                 "AND json_extract(metadata_json, '$.opinion') IS NULL "
                 "AND collection_id IN (SELECT id FROM collections WHERE kind = 'podcast' AND subscribed = 0 AND json_extract(metadata_json, '$.found') = 1) "
                 "AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = content_items.id)"),
            {"l": lang, "before": to_iso(utc_now() - timedelta(days=FRESH_DAYS))},
        )
    return {"added": added, "shows": names}


def add_episode(engine: Engine, lang: str, feed_url: str, guid: str, known: dict[str, Any] | None = None, fetch=feeds.fetch_text) -> dict[str, Any]:  # noqa: ANN001
    """An episode found by searching, as an item of yours to play; its show isn't followed for it. `known`: what the
    search said of it, for an old one its feed no longer lists."""
    from app.services import content

    with engine.connect() as conn:
        existing = suggested._item_of(conn, feed_url, guid)
        if existing is not None:
            return content.get_item(conn, existing)
    try:
        show = feeds.parse_podcast(fetch(podcasts._valid_feed_url(feed_url)))
    except feeds.FeedError as exc:
        if not known:
            raise podcasts.PodcastError(str(exc)) from exc
        show = feeds.Podcast(title=known["show"], author=known.get("author"), image=known.get("image"), language=lang, description="", link=None, episodes=[])
    episode = next((e for e in show.episodes if e.guid == guid or (known and e.audio_url == known["audio_url"])), None)
    if episode is None and known:
        episode = feeds.Episode(
            guid=guid, title=known["title"], published=known.get("published"), audio_url=known["audio_url"], audio_type="audio/mpeg", audio_bytes=None,
            duration_sec=known.get("duration_sec"), image=known.get("image"), number=None, description=known.get("description") or "", link=known.get("link"), transcripts=[],
        )
    if episode is None:
        raise podcasts.PodcastError("The show no longer lists this episode.")
    show.episodes = [episode]
    ready = podcasts._transcripts_ahead(lang, [episode], fetch)
    with writing(engine) as conn:
        collection = conn.execute(text("SELECT id FROM collections WHERE language_code = :l AND kind = 'podcast' AND source_url = :u"),
                                  {"l": lang, "u": feed_url}).scalar()
        if collection is None:
            collection = conn.execute(
                text("INSERT INTO collections (language_code, kind, title, creator, source_url, subscribed, metadata_json) VALUES (:l, 'podcast', :t, :a, :u, 0, :m)"),
                {"l": lang, "t": show.title, "a": show.author, "u": feed_url,
                 "m": json.dumps({"image": show.image, "description": show.description, "link": show.link, "feed_language": show.language})},
            ).lastrowid
        podcasts._store_episodes(conn, lang, collection, show, origin="user_added", fetch=ready)
        item = suggested._item_of(conn, feed_url, episode.guid)
        if item is None:
            raise podcasts.PodcastError("This episode is too short or too long to add.")
        return content.get_item(conn, item)
