"""Search for anything to watch or read, from several places at once; results show as soon as each place answers.

A search asks its providers side by side (none waits for another):
  video    library    what's already in the app (instant)
           youtube    YouTube's own search through yt-dlp (no key), with titles as shown in your language
           playlists  YouTube's search for whole playlists (its "Playlists" filter); a pasted playlist link finds that
                      one. A playlist isn't measured: it opens on its own page (services/playlists.py)
  article  library    what's already in the app
           news       Bing News' RSS search in your language and region (no key); its links point at the articles
           wikipedia  Wikipedia's search in your language (no key)
           texts      inside the texts on your shelves (services/text_search.py)
           sites      the sites the app follows, the ones it found itself too: a blog's own search, else its newest
           wikis      Wikisource (stories, older texts) and Wikivoyage (travel)
  podcast  library    episodes in the app
           episodes   single episodes, by what they're about (Apple's directory, no key)
           shows      whole shows
What you type can hold "an exact phrase", -words to leave out and site:example.org. English words are looked up in
Wikipedia, and what they're called in your language is searched instead (nothing for a word that exists in it).
Starting a search returns at once with its id and whatever is already known; the page polls it. Each provider's results
are added the moment it answers, in its own order, and the same video or address from two providers is shown once. A
provider that fails or is slow holds up nothing: its error is reported for it alone, and the others' results stay.

Every result a provider returns stays in the list, whatever its level, language or captions: rating decides how a
result is shown and where it goes when you sort by "best for me", never whether you can see it.

Rating happens after, in the background:
  measuring  a video's captions in your language are fetched and analysed, an article is read and analysed: a few at a
             time, the newest search first (an older search on the same page you've left stops being measured, its
             unmeasured results are marked "unchecked" and stay)
  ranking    each result's fit for you, from its place in the provider's list (relevance to what you typed), your level
             (the measured coverage, calibrated: services/calibration.py) and your taste (channels and sites you like,
             lengths you finish: services/taste.py). The best are marked `pick`. The order shown stays the search's own
             unless the page sorts by `rank`.
Scrolling to the end asks for more (more()): every provider that pages (all of these do) fetches its next page, once at
a time; a provider whose page brings nothing new is done. Repeating a recent search reuses it (SEARCH_CACHE_SECONDS).
"""

from __future__ import annotations

import html
import re
import threading
import time
import uuid
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from itertools import zip_longest
from typing import Any
from urllib.parse import parse_qs, quote, quote_plus, urlparse, urlunparse

import httpx
from sqlalchemy import Engine, text
from sqlalchemy.exc import OperationalError

from app.config import AppConfig
from app.ingest import documents, youtube
from app.ingest.feeds import USER_AGENT
from app.languages import registry
from app.languages.detect import looks_like
from app.services import catalog, content, reading, web_sources

ALL_BANDS = ["too_easy", "comfortable", "i_plus_1", "stretch", "too_hard"]
VIDEO_RESULTS = 18
PLAYLIST_RESULTS = 12
ARTICLE_RESULTS = 10  # per provider and page: the news and Wikipedia each give this many
LIBRARY_RESULTS = 12
KEEP_SECONDS = 30 * 60
SEARCH_CACHE_SECONDS = 10 * 60  # the same words searched again within this time get the same results back
SLOW_SECONDS = 12.0  # a provider that hasn't answered by then is shown as slow (its results still come when it does)
MEASURERS = 4
PROVIDERS = {
    "video": ("library", "youtube", "playlists"), "article": ("library", "texts", "news", "sites", "wikipedia", "wikis"),
    "podcast": ("library", "episodes", "shows"),
}
PROVIDER_NAMES = {
    "library": "Your library", "youtube": "YouTube", "playlists": "YouTube playlists", "news": "News", "wikipedia": "Wikipedia",
    "texts": "Inside your texts", "sites": "Sites you follow", "wikis": "Wikisource and Wikivoyage", "episodes": "Episodes", "shows": "Shows",
}
# Wikimedia asks automated clients to name themselves; this names the kind of client, nothing about the person
WIKI_AGENT = "LingoOS/0.8 (personal language-learning app; +https://www.mediawiki.org/wiki/API:Etiquette)"
PICK_BANDS = {"i_plus_1", "comfortable", "stretch"}

_SEARCHES: dict[str, dict[str, Any]] = {}
_RECENT: dict[tuple[str, str, str], str] = {}  # (language, kind, words) -> search id
_LOCK = threading.RLock()
_GENERATION = [0]
_PROVIDER_POOL = ThreadPoolExecutor(max_workers=8, thread_name_prefix="search-provider")


class SearchError(RuntimeError):
    pass


# ------------------------------------------------------------------ starting a search


def start(engine: Engine, cfg: AppConfig, lang: str, kind: str, query: str) -> dict[str, Any]:
    """Start a search and return at once: providers answer in the background (poll snapshot())."""
    query = " ".join(query.split())[:200]
    if not query:
        raise SearchError("Type something to search for.")
    if kind not in PROVIDERS:
        raise SearchError("Search for videos, podcasts or articles.")
    _forget_old()
    key = (lang, kind, query.casefold())
    with _LOCK:
        _GENERATION[0] += 1
        recent = _SEARCHES.get(_RECENT.get(key, ""))
        if recent and time.time() - recent["at"] < SEARCH_CACHE_SECONDS and not any(
            p["state"] == "failed" for p in recent["providers"].values()
        ):
            recent["generation"] = _GENERATION[0]  # searched again: measured first again
            recent["reused"] = True
            _supersede(recent)
            for result in recent["results"]:
                if result["state"] == "unchecked" and _measurable(result, kind):
                    result["state"] = "measuring"
                    _queue_measure(engine, cfg, recent, result)
            search_id = recent["id"]
        else:
            search_id = uuid.uuid4().hex[:12]
            state = {
                "id": search_id, "language": lang, "kind": kind, "query": query, "at": time.time(),
                "started": time.monotonic(), "generation": _GENERATION[0], "results": [], "keys": {},
                "providers": {name: _provider_state() for name in PROVIDERS[kind]},
                "first_result_ms": None, "taste": None, "reused": False, "ask": parse_query(query), "also": None,
                "also_known": threading.Event(),
            }
            if kind != "video":
                threading.Thread(target=_other_words, args=(state,), name="search-words", daemon=True).start()
            _SEARCHES[search_id] = state
            _RECENT[key] = search_id
            _supersede(state)
            for name in PROVIDERS[kind]:
                _run_provider(engine, cfg, state, name)
            threading.Thread(target=_load_taste, args=(engine, state), name="search-taste", daemon=True).start()
    return snapshot(engine, search_id)


def more(engine: Engine, cfg: AppConfig, search_id: str) -> dict[str, Any]:
    """The next page from every provider that has more and isn't already fetching one (scrolling to the end)."""
    with _LOCK:
        state = _SEARCHES.get(search_id)
        if not state:
            raise KeyError(search_id)
        for name, provider in state["providers"].items():
            if provider["more"] and provider["state"] not in ("running",):
                provider["page"] += 1
                _run_provider(engine, cfg, state, name)
    return snapshot(engine, search_id)


def _provider_state() -> dict[str, Any]:
    return {"state": "running", "error": None, "count": 0, "page": 0, "more": True, "ms": None, "since": time.monotonic()}


def _forget_old() -> None:
    with _LOCK:
        for key in [k for k, v in _SEARCHES.items() if time.time() - v["at"] > KEEP_SECONDS]:
            del _SEARCHES[key]
        for key in [k for k, v in _RECENT.items() if v not in _SEARCHES]:
            del _RECENT[key]


def _supersede(state: dict[str, Any]) -> None:
    """A new search on the same page: the older ones' results that weren't measured yet stay, marked "unchecked"."""
    for other in _SEARCHES.values():
        if other is state or other["language"] != state["language"] or other["kind"] != state["kind"]:
            continue
        if other["generation"] < state["generation"]:
            other["superseded"] = True
    state["superseded"] = False


def _run_provider(engine: Engine, cfg: AppConfig, state: dict[str, Any], name: str) -> None:
    provider = state["providers"][name]
    provider.update(state="running", error=None, since=time.monotonic())
    page = provider["page"]

    def work() -> None:
        began = time.monotonic()
        ask = state["ask"]
        try:
            if state["kind"] == "video":
                asked = state["query"]
            else:
                state["also_known"].wait(4)
                # an English word: what it's called in your language finds things in it, the word itself English ones
                asked = state["also"] if state["also"] and name != "library" else ask["full"] if name in KNOWS_OPERATORS else ask["words"]
                if state["also"]:
                    ask = {**ask, "exact": []}
            found = FETCH[name](engine, state["language"], asked, page, state["kind"]) if _asks(name, ask) else []
        except Exception as exc:  # noqa: BLE001 - one provider failing never breaks the others
            with _LOCK:
                provider.update(state="failed", error=_short(exc), ms=round((time.monotonic() - began) * 1000))
                provider["page"] = page - 1  # scrolling on asks for the same page again
            return
        added = _add_results(engine, cfg, state, name, [r for r in found if _wanted(r, ask, name)], page)
        with _LOCK:
            provider.update(state="done", ms=round((time.monotonic() - began) * 1000))
            provider["count"] += added
            # a page with nothing new (or a short one) means the provider has no more
            provider["more"] = added > 0 and len(found) >= PAGE_SIZE.get(name, 1)

    _PROVIDER_POOL.submit(work)


def _short(exc: BaseException) -> str:
    if isinstance(exc, youtube.YouTubeError):
        return f"YouTube: {exc}"[:200]
    if isinstance(exc, httpx.TimeoutException):
        return "it took too long to answer"
    if isinstance(exc, httpx.HTTPStatusError):
        return f"it answered {exc.response.status_code}"
    if isinstance(exc, httpx.HTTPError):
        return "couldn't reach it (offline?)"
    return f"{type(exc).__name__}: {exc}"[:200]


# ------------------------------------------------------------------ results


def result_key(result: dict[str, Any]) -> str:
    """What makes two results the same: the video or playlist, else the article's address, else the item."""
    if result.get("playlist_id"):
        return f"pl:{result['playlist_id']}"
    if result.get("feed_url"):
        return f"ep:{result['feed_url']}#{result['guid']}" if result.get("guid") else f"show:{result['feed_url']}"
    if result.get("video_id"):
        return f"yt:{result['video_id']}"
    if result.get("url"):
        return f"url:{normalize_url(result['url'])}"
    return f"item:{result.get('item_id')}"


_TRACKING = re.compile(r"^(utm_|fbclid$|gclid$|ocid$|cvid$|ei$|ref$|at_)")


def normalize_url(url: str) -> str:
    """The same article under small variations of its address: http/https, www., a trailing slash, tracking tags."""
    parsed = urlparse(url.strip())
    host = parsed.netloc.lower().removeprefix("www.").removeprefix("m.")
    query = "&".join(sorted(p for p in parsed.query.split("&") if p and not _TRACKING.match(p.split("=")[0].lower())))
    return urlunparse(("", host, parsed.path.rstrip("/") or "/", "", query, ""))[2:]


def _measurable(result: dict[str, Any], kind: str) -> bool:
    if result.get("playlist_id"):
        return False  # a playlist's level is that of its videos: checked once you save it
    if kind == "podcast":
        return bool(result.get("guid"))
    return bool(result.get("video_id")) if kind == "video" else bool(result.get("url"))


def _add_results(engine: Engine, cfg: AppConfig, state: dict[str, Any], provider: str, found: list[dict[str, Any]],
                 page: int) -> int:
    """Add a provider's results in its order, without the ones already there; returns how many were new."""
    fresh: list[dict[str, Any]] = []
    with _LOCK:
        for position, raw in enumerate(found):
            result = {
                "item_id": None, "video_id": None, "url": None, "title": "", "site": None, "image": None, "channel": None,
                "duration_sec": None, "word_count": None, "snippet": None, "state": "measuring", "error": None,
                "playlist_id": None, "video_count": None, "thumbnail_video": None, "published": None, "feed_url": None, "guid": None,
                "level": None, **raw,
                "provider": provider, "position": page * PAGE_SIZE.get(provider, len(found)) + position,
            }
            key = result_key(result)
            existing = state["keys"].get(key)
            if existing is not None:
                existing.setdefault("also", []).append(provider)  # found by two providers: a little more relevant
                continue
            result["key"] = key
            result["order"] = len(state["results"])
            if result["state"] == "measuring" and not _measurable(result, state["kind"]):
                result["state"] = "unchecked"
            state["keys"][key] = result
            state["results"].append(result)
            fresh.append(result)
        if fresh and state["first_result_ms"] is None:
            state["first_result_ms"] = round((time.monotonic() - state["started"]) * 1000)
    if state["kind"] == "video":
        _store_videos(engine, state, fresh)
    for result in fresh:
        if result["state"] == "measuring":
            _queue_measure(engine, cfg, state, result)
    return len(fresh)


def _store_videos(engine: Engine, state: dict[str, Any], results: list[dict[str, Any]]) -> None:
    """YouTube finds become (candidate) items in one short write, so they can be opened at once."""
    new = [r for r in results if r.get("video_id") and not r.get("item_id")]
    if not new:
        return

    def work(conn):  # noqa: ANN001, ANN202
        for result in new:
            item_id = content.upsert_youtube(
                conn, state["language"], result["video_id"], title=result["title"], channel=result.get("channel"),
                duration=result.get("duration_sec"), origin="scraper", status="candidate",
            )
            # found before with a title YouTube had translated into English: keep the original one
            conn.execute(text("UPDATE content_items SET title = :t WHERE id = :i AND origin = 'scraper'"), {"t": result["title"], "i": item_id})
            meta = content.get_item(conn, item_id)["metadata"] or {}
            if "discovered_via" not in meta:
                content.set_metadata(conn, item_id, discovered_via=f"search: {state['query']}", channel_url=result.get("channel_url"))
            result["item_id"] = item_id

    try:
        _write(engine, work)
    except Exception as exc:  # noqa: BLE001 - the results still show; opening one adds it then
        for result in new:
            result["error"] = f"not saved yet: {exc}"[:160]


# ------------------------------------------------------------------ providers


def _library(engine: Engine, lang: str, query: str, page: int, kind: str) -> list[dict[str, Any]]:
    """What's already in the app for this language whose title, channel or site has every word you typed."""
    types = {"video": content.VIDEO_TYPES, "podcast": ("podcast_episode",)}.get(kind, content.READ_TYPES)
    words = [w for w in query.split() if len(w) >= 2][:6] or [query]
    where = " AND ".join(
        f"(ci.title LIKE :w{n} OR ci.creator LIKE :w{n} OR json_extract(ci.metadata_json, '$.site') LIKE :w{n})" for n in range(len(words))
    )
    type_list = ", ".join(f"'{t}'" for t in types)
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT ci.id, ci.type, ci.title, ci.creator, ci.external_id, ci.source_url, ci.duration_sec, ci.word_count, "
                "ci.analysis_status, json_extract(ci.metadata_json, '$.image'), json_extract(ci.metadata_json, '$.site'), "
                "json_extract(ci.metadata_json, '$.captions'), json_extract(ci.metadata_json, '$.other_language'), "
                "COALESCE(cs.estimated, 1), ci.published_at FROM content_items ci LEFT JOIN content_scores cs ON cs.content_item_id = ci.id "
                f"WHERE ci.language_code = :l AND ci.type IN ({type_list}) AND ci.status NOT IN ('dismissed', 'archived') "
                f"AND {where} ORDER BY (ci.analysis_status = 'done') DESC, ci.last_opened_at DESC, ci.id DESC "
                "LIMIT :n OFFSET :o"
            ),
            {"l": lang, "n": LIBRARY_RESULTS, "o": page * LIBRARY_RESULTS, **{f"w{n}": f"%{w}%" for n, w in enumerate(words)}},
        ).all()
    out = []
    for (item_id, item_type, title, creator, external_id, url, duration, words_, status, image, site, captions, other,
         estimated, published) in rows:
        if other:
            state = "other_language"
        elif status == "done" and not estimated:
            state = "ready"
        elif item_type == "youtube" and captions != "none":
            state = "measuring"
        elif captions == "none":
            state = "no_captions"
        else:
            state = "ready" if status == "done" else "unchecked"
        out.append({
            "item_id": item_id, "video_id": external_id if item_type == "youtube" else None, "url": url if item_type != "youtube" else None,
            "title": title, "channel": creator, "site": site, "image": image, "duration_sec": duration, "word_count": words_,
            "state": state, "published": published,
        })
    return out


def _youtube(engine: Engine, lang: str, query: str, page: int, kind: str = "video") -> list[dict[str, Any]]:  # noqa: ARG001
    listings = youtube.search(query, VIDEO_RESULTS, lang=lang, start=page * VIDEO_RESULTS + 1)
    with engine.connect() as conn:
        known = {
            row[0]: (row[1], row[2], row[3])
            for row in conn.execute(
                text(
                    "SELECT external_id, id, analysis_status, metadata_json FROM content_items WHERE source = 'youtube' "
                    f"AND language_code = :l AND external_id IN ({','.join(f':v{n}' for n in range(len(listings))) or 'NULL'})"
                ),
                {"l": lang, **{f"v{n}": v.video_id for n, v in enumerate(listings)}},
            )
        }
    out = []
    for video in listings:
        item_id, status, meta_json = known.get(video.video_id, (None, None, None))
        meta = _json(meta_json)
        if meta.get("other_language"):
            state = "other_language"
        elif status == "done":
            state = "ready"
        elif meta.get("captions") == "none":
            state = "no_captions"
        else:
            state = "measuring"
        out.append({
            "item_id": item_id, "video_id": video.video_id, "title": video.title, "channel": video.channel,
            "channel_url": video.channel_url, "duration_sec": video.duration, "state": state,
        })
    return out


def _playlists(engine: Engine, lang: str, query: str, page: int, kind: str = "video") -> list[dict[str, Any]]:  # noqa: ARG001
    """Whole playlists, as YouTube's search lists them with its "Playlists" filter; a pasted playlist link is that one."""
    link = "list=" in query
    pasted = youtube.parse_playlist_id(query) if link or (" " not in query and re.search(r"[0-9_-]", query)) else None
    found: list[youtube.Playlist] = []
    if pasted:
        if page:
            return []
        try:
            found = [youtube.playlist(pasted, 1, 1, lang=lang)[0]]
        except youtube.YouTubeError:
            if link:
                raise
            # a word that only looked like a playlist id: search for it instead
    if not found:
        found = youtube.search_playlists(query, PLAYLIST_RESULTS, lang=lang, start=page * PLAYLIST_RESULTS + 1)
    return [
        {
            "playlist_id": p.playlist_id, "title": p.title, "channel": p.channel, "channel_url": p.channel_url,
            "thumbnail_video": p.thumbnail_video, "video_count": p.count, "state": "playlist",
            "url": f"https://www.youtube.com/playlist?list={p.playlist_id}",
        }
        for p in found
    ]


def _json(value: str | None) -> dict[str, Any]:
    import json

    try:
        return json.loads(value or "{}") or {}
    except ValueError:
        return {}


def _market(engine: Engine, lang: str) -> tuple[str, str]:
    with engine.connect() as conn:
        variant = conn.execute(text("SELECT variant FROM languages WHERE code = :c"), {"c": lang}).scalar()
    return _bing_market(lang, variant)


def _bing_market(lang: str, variant: str | None) -> tuple[str, str]:
    spec = registry.spec(lang)
    locale = spec.variant(variant).locale  # e.g. pt-BR, fr-CA, zh-TW
    return locale.split("-")[0], locale


def _news(engine: Engine, lang: str, query: str, page: int, kind: str = "article") -> list[dict[str, Any]]:  # noqa: ARG001
    setlang, market = _market(engine, lang)
    url = (
        f"https://www.bing.com/news/search?q={quote_plus(query)}&format=rss&setlang={setlang}"
        f"&mkt={market}&cc={market.split('-')[-1]}&first={page * ARTICLE_RESULTS + 1}"
    )
    response = httpx.get(url, headers={"User-Agent": USER_AGENT}, timeout=12, follow_redirects=True)
    response.raise_for_status()
    out = []
    for item in re.findall(r"<item>(.*?)</item>", response.text, re.S)[: ARTICLE_RESULTS * 2]:
        link = _article_url(re.search(r"<link>(.*?)</link>", item, re.S))
        if not link:
            continue
        title = html.unescape(re.sub(r"<[^>]+>", "", (re.search(r"<title>(.*?)</title>", item, re.S) or [None, ""])[1])).strip()
        source = re.search(r"<News:Source>(.*?)</News:Source>", item, re.S)
        image = re.search(r"<News:Image>(.*?)</News:Image>", item, re.S)
        snippet = re.search(r"<description>(.*?)</description>", item, re.S)
        out.append({
            "url": link, "title": title or link, "site": html.unescape(source.group(1)).strip() if source else urlparse(link).netloc,
            "image": html.unescape(image.group(1)).strip() if image else None,
            "published": web_sources.iso_date(web_sources._tag(item, "pubDate")),
            "snippet": html.unescape(re.sub(r"<[^>]+>", "", snippet.group(1))).strip()[:240] if snippet else None,
        })
    return _with_known_articles(engine, lang, out[:ARTICLE_RESULTS])


def _article_url(match: re.Match[str] | None) -> str | None:
    """Bing wraps each link in its click tracker: the real address is its `url` parameter."""
    if not match:
        return None
    raw = html.unescape(match.group(1).strip())
    inner = parse_qs(urlparse(raw).query).get("url")
    url = inner[0] if inner else raw
    return url if url.startswith(("http://", "https://")) else None


def _wiki_host(lang: str, locale: str) -> tuple[str, dict[str, str]]:
    if lang == "zh":
        return "zh", {"variant": "zh-tw" if locale.endswith(("TW", "HK")) else "zh-cn"}
    return lang, {}


def _wikipedia(engine: Engine, lang: str, query: str, page: int, kind: str = "article") -> list[dict[str, Any]]:  # noqa: ARG001
    return _wiki(engine, lang, query, page, "wikipedia", "Wikipedia")


ENTRY = re.compile(r"^[A-ZÄÖÜ]{2,6}\d*:")  # Wikisource's old encyclopaedias, by abbreviation ("RE:Mulciber"): nothing to read for pleasure
WIKIVOYAGE = ("de", "es", "fr", "it", "ja", "pt", "ro", "ru", "zh", "hi", "bn")


def _wikis(engine: Engine, lang: str, query: str, page: int, kind: str = "article") -> list[dict[str, Any]]:  # noqa: ARG001
    texts = [r for r in _wiki(engine, lang, query, page, "wikisource", "Wikisource") if not ENTRY.match(r["title"])]
    travel = _wiki(engine, lang, query, page, "wikivoyage", "Wikivoyage") if lang in WIKIVOYAGE else []
    return [r for pair in zip_longest(texts, travel) for r in pair if r]


def _wiki(engine: Engine, lang: str, query: str, page: int, project: str, name: str) -> list[dict[str, Any]]:
    _setlang, locale = _market(engine, lang)
    host, extra = _wiki_host(lang, locale)
    response = httpx.get(
        f"https://{host}.{project}.org/w/api.php",
        params={
            "action": "query", "generator": "search", "gsrsearch": query, "gsrlimit": ARTICLE_RESULTS,
            "gsroffset": page * ARTICLE_RESULTS, "gsrnamespace": 0, "prop": "pageimages|info|extracts", "piprop": "thumbnail",
            "pithumbsize": 640, "inprop": "url", "exintro": 1, "explaintext": 1, "exsentences": 2, "exlimit": ARTICLE_RESULTS,
            "format": "json", "formatversion": 2, **extra,
        },
        headers={"User-Agent": WIKI_AGENT},
        timeout=10,
    )
    response.raise_for_status()
    pages = sorted((response.json().get("query") or {}).get("pages") or [], key=lambda p: p.get("index", 0))
    out = [
        {
            "url": p.get("fullurl") or f"https://{host}.{project}.org/wiki/{quote_plus(p['title'].replace(' ', '_'))}",
            "title": p.get("title") or "", "site": name, "image": (p.get("thumbnail") or {}).get("source"),
            "snippet": (p.get("extract") or "").strip()[:240] or None,
        }
        for p in pages
        if p.get("title")
    ]
    return _with_known_articles(engine, lang, out)


# ------------------------------------------------------------------ what you typed

KNOWS_OPERATORS = ("wikipedia", "wikis")  # they understand "a phrase" and -word themselves
ONLY_SITE = ("library", "news", "sites")  # places where asking for one site makes sense


def parse_query(query: str) -> dict[str, Any]:
    """"an exact phrase", -word (or -"a phrase") to leave out, and site:example.org, apart from the words."""
    exact, without, site = [], [], None
    rest = []
    for minus, phrase, word in re.findall(r'(?:(?<=\s)|^)(-?)(?:"([^"]+)"|(\S+))', query):
        value = phrase or word
        if minus:
            without.append(value.casefold())
        elif not phrase and value.lower().startswith("site:") and len(value) > 5:
            site = re.sub(r"^https?://", "", value[5:].lower()).removeprefix("www.").strip("/")
        elif phrase:
            exact.append(phrase.casefold())
            rest.append(phrase)
        else:
            rest.append(word)
    words = " ".join(rest).strip() or (site or "").split(".")[0] or query
    full = " ".join([*(f'"{e}"' for e in exact), *(r for r in rest if r.casefold() not in exact), *(f"-{w}" if " " not in w else f'-"{w}"' for w in without)])
    return {"words": words, "full": full or words, "exact": exact, "without": without, "site": site}


def _asks(name: str, ask: dict[str, Any]) -> bool:
    return not ask["site"] or name in ONLY_SITE


def _wanted(result: dict[str, Any], ask: dict[str, Any], provider: str) -> bool:
    said = " ".join(str(result.get(k) or "") for k in ("title", "snippet", "site", "channel")).casefold()
    if any(w in said for w in ask["without"]):
        return False
    if provider not in (*KNOWS_OPERATORS, "texts") and any(e not in said for e in ask["exact"]):
        return False
    host = web_sources.host_of(result.get("url") or "")
    return not ask["site"] or host == ask["site"] or host.endswith("." + ask["site"])


_WORDS: dict[tuple[str, str], str | None] = {}
COMMON_WORD = 15_000  # a word this common in your language is taken as that language's


def in_your_language(lang: str, words: str) -> str | None:
    """What an English word is called in your language: the title of the same Wikipedia page there. None when the words
    are your language's already, or there's no such page."""
    from app.languages.frequency import rank_of

    if not re.fullmatch(r"[A-Za-z][A-Za-z' -]{1,60}", words) or len(words.split()) > 4:
        return None
    if any((rank_of(lang, w) or COMMON_WORD + 1) <= COMMON_WORD for w in words.split()):
        return None
    key = (lang, words.casefold())
    if key not in _WORDS:
        response = httpx.get(
            "https://en.wikipedia.org/w/api.php",
            params={"action": "query", "titles": words[0].upper() + words[1:], "redirects": 1, "prop": "langlinks", "lllang": lang, "format": "json",
                    "formatversion": 2},
            headers={"User-Agent": WIKI_AGENT}, timeout=4,
        )
        pages = (response.json().get("query") or {}).get("pages") or [{}]
        links = pages[0].get("langlinks") or [{}]
        title = re.sub(r"\s*[(（].*$", "", links[0].get("title") or "").strip()
        _WORDS[key] = title if title and title.casefold() != words.casefold() else None
    return _WORDS[key]


def _other_words(state: dict[str, Any]) -> None:
    try:
        if not state["ask"]["site"]:
            state["also"] = in_your_language(state["language"], state["ask"]["words"])
    except Exception:  # noqa: BLE001 - an extra: what you typed is searched anyway
        pass
    finally:
        state["also_known"].set()


# ------------------------------------------------------------------ more places


def _texts(engine: Engine, lang: str, query: str, page: int, kind: str = "article") -> list[dict[str, Any]]:  # noqa: ARG001
    """Inside the texts on your shelves: where each says it."""
    from app.services import text_search

    if page:
        return []
    with engine.connect() as conn:
        found = text_search.search(conn, query, lang=lang)["items"]
    return [
        {"item_id": f["item"]["id"], "title": f["item"]["title"], "channel": f["item"]["creator"], "state": "ready",
         "snippet": "".join(f["hits"][0][k] for k in ("before", "match", "after")) if f["hits"] else None}
        for f in found
    ]


SITES_ASKED = 16
_SITE_CACHE: dict[str, tuple[float, str]] = {}


def _page(url: str, minutes: int = 30) -> str:
    cached = _SITE_CACHE.get(url)
    if cached and time.time() - cached[0] < minutes * 60:
        return cached[1]
    body = web_sources.get_page(url, timeout=6)[1]
    if len(_SITE_CACHE) > 300:
        _SITE_CACHE.clear()
    _SITE_CACHE[url] = (time.time(), body)
    return body


def _on_site(feed: dict[str, Any], query: str) -> list[dict[str, Any]]:
    """A WordPress blog (its feed ends in /feed) answers searches as a feed; of any other site, its newest articles."""
    from app.ingest import feeds

    entries, searched = [], False
    if match := re.fullmatch(r"(https?://[^?]+?)/feed/?", feed["url"]):
        address = f"{match[1]}/?s={quote_plus(query)}&feed=rss2"
        root = "{0.scheme}://{0.netloc}".format(urlparse(address))
        try:
            if web_sources.allowed(_page(f"{root}/robots.txt", 24 * 60), address):
                entries, searched = feeds.parse_feed(_page(address)), True
        except feeds.FeedError:
            pass
    if feed.get("links") and "/wiki/" in feed["url"]:  # an encyclopaedia: the page of that name
        name = query.strip()[:1].upper() + query.strip()[1:]
        address = f"{feed['url'].rsplit('/', 1)[0]}/{quote(name.replace(' ', '_'))}"
        try:
            _page(address)
            entries, searched = [feeds.FeedEntry(name, address, None)], True
        except feeds.FeedError:
            pass
    if not searched:
        entries = feeds.read_source(_page(feed["url"]), feed["url"], feed.get("links"))
        words = [w.casefold() for w in query.split()]
        entries = [e for e in entries if all(w in e.title.casefold() for w in words)]
    return [
        {"url": e.url, "title": e.title, "site": feed.get("name") or web_sources.host_of(e.url), "published": web_sources.iso_date(e.published)}
        for e in entries[:6]
    ]


def _sites(engine: Engine, lang: str, query: str, page: int, kind: str = "article") -> list[dict[str, Any]]:  # noqa: ARG001
    from app.config import load_config
    from app.ingest.feeds import FeedError
    from app.services.discover import load_sources
    from app.services.pacing import fan_out

    if page:
        return []
    with engine.connect() as conn:
        found = web_sources.followed(conn, lang)
    listed = [f for f in (load_sources(load_config())["languages"].get(lang) or {}).get("feeds") or [] if f.get("url")]
    lists = []
    for _feed, got, error in fan_out((listed + found[::-1])[:SITES_ASKED], lambda f: _on_site(f, query), workers=10, name="search-sites"):
        if error is not None and not isinstance(error, FeedError):
            raise error
        lists.append(got or [])
    return _with_known_articles(engine, lang, [r for row in zip_longest(*lists) for r in row if r][: PAGE_SIZE["sites"]])


EPISODE_RESULTS = 15
_EPISODES: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}


def known_episode(feed_url: str, guid: str) -> dict[str, Any] | None:
    return (_EPISODES.get((feed_url, guid)) or (0, None))[1]


def _named(engine: Engine, lang: str, title: str, author: str | None, about: str | None, episode: str = "") -> dict[str, Any] | None:
    """The level a show or episode names itself, as a band next to yours."""
    from app.engine.profile import get_profile
    from app.services import calibration, podcasts

    named = podcasts.named_level(lang, title, author, about, episode)
    if not named:
        return None
    with engine.connect() as conn:
        offset = podcasts.level_offset(named, (get_profile(conn, lang) or {}).get("level"))
        lo, hi = calibration.window(conn, lang, "podcast_episode")
    band = calibration.band_and_fit(max(0.5, min(0.995, (lo + hi) / 2 + offset)), lo, hi)[0] if offset is not None else None
    return {"coverage": None, "band": band, "basis": "label", "named": podcasts.level_label(named)}


def _episodes(engine: Engine, lang: str, query: str, page: int, kind: str = "podcast") -> list[dict[str, Any]]:  # noqa: ARG001
    from app.services import podcast_finder, podcasts

    found = podcast_finder.episode_search(query, podcasts.COUNTRIES.get(lang, ("us",))[0], limit=min(200, (page + 1) * EPISODE_RESULTS + 1))
    out = []
    if len(_EPISODES) > 2000:
        _EPISODES.clear()
    for e in found[page * EPISODE_RESULTS : (page + 1) * EPISODE_RESULTS]:
        _EPISODES[(e["feed_url"], e["guid"])] = (time.time(), e)
        with engine.connect() as conn:
            item = podcast_item(conn, e["feed_url"], e["guid"])
        foreign = catalog.other_language_title(e["title"], lang) or (len(e["description"]) > 120 and not looks_like(lang, e["description"]))
        level = _named(engine, lang, e["show"], e["author"], e["title"], e["title"])
        out.append({
            "item_id": item, "feed_url": e["feed_url"], "guid": e["guid"], "title": e["title"], "channel": e["show"], "image": e["image"],
            "published": e["published"], "duration_sec": e["duration_sec"], "snippet": re.sub(r"<[^>]+>", " ", e["description"])[:240] or None,
            "level": level, "state": "ready" if item else "other_language" if foreign and not level else "measuring",
        })
    return sorted(out, key=lambda r: r["state"] == "other_language")  # those in another language after the others


def podcast_item(conn, feed_url: str, guid: str) -> int | None:  # noqa: ANN001
    from app.services.podcast_suggestions import _item_of

    return _item_of(conn, feed_url, guid)


def _shows(engine: Engine, lang: str, query: str, page: int, kind: str = "podcast") -> list[dict[str, Any]]:  # noqa: ARG001
    from app.services import podcasts

    if page:
        return []
    return [
        {"feed_url": s["feed_url"], "title": s["title"], "channel": s["author"], "image": s["image"], "site": s["genre"], "video_count": s["episodes"],
         "level": _named(engine, lang, s["title"], s["author"], None), "state": "unchecked"}
        for s in podcasts.search(lang, query)
    ]


def _with_known_articles(engine: Engine, lang: str, results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Articles read before are already rated: they're ready at once."""
    if not results:
        return results
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                "SELECT source_url, id, analysis_status FROM content_items WHERE language_code = :l AND source_url IN "
                f"({','.join(f':u{n}' for n in range(len(results)))})"
            ),
            {"l": lang, **{f"u{n}": r["url"] for n, r in enumerate(results)}},
        ).all()
    known = {row[0]: (row[1], row[2]) for row in rows}
    for result in results:
        if result["url"] in known:
            result["item_id"], status = known[result["url"]]
            result["state"] = "ready" if status == "done" else "measuring"
    return results


# (engine, language, words, page from 0, kind) -> results in the provider's order; replaceable in tests
FETCH: dict[str, Callable[[Engine, str, str, int, str], list[dict[str, Any]]]] = {
    "youtube": _youtube, "playlists": _playlists, "news": _news, "wikipedia": _wikipedia, "library": _library,
    "texts": _texts, "sites": _sites, "wikis": _wikis, "episodes": _episodes, "shows": _shows,
}
PAGE_SIZE = {
    "youtube": VIDEO_RESULTS, "playlists": PLAYLIST_RESULTS, "news": ARTICLE_RESULTS, "wikipedia": ARTICLE_RESULTS,
    "library": LIBRARY_RESULTS, "texts": 40, "sites": 40, "wikis": ARTICLE_RESULTS, "episodes": EPISODE_RESULTS, "shows": 20,
}


# ------------------------------------------------------------------ suggestions while typing

_SUGGESTED: dict[tuple[str, str, str], tuple[float, list[str]]] = {}


def suggest(engine: Engine, lang: str, kind: str, query: str) -> list[str]:
    """Completions as you type, in your language and region: YouTube's for videos, Google's for the news."""
    query = " ".join(query.split())[:100]
    if not query:
        return []
    key = (lang, kind, query.lower())
    cached = _SUGGESTED.get(key)
    if cached and time.time() - cached[0] < 600:
        return cached[1]
    hl, market = _market(engine, lang)
    params = {"client": "firefox", "hl": hl, "gl": market.split("-")[-1], "q": query}
    if kind == "video":
        params["ds"] = "yt"
    try:
        response = httpx.get("https://suggestqueries.google.com/complete/search", params=params,
                             headers={"User-Agent": USER_AGENT}, timeout=4)
        data = response.json()
        found = [str(s) for s in data[1] if isinstance(s, str)][:8] if isinstance(data, list) and len(data) > 1 else []
    except (httpx.HTTPError, ValueError):
        return []  # suggestions are a nicety: typing and searching still work
    if len(_SUGGESTED) > 500:
        _SUGGESTED.clear()
    _SUGGESTED[key] = (time.time(), found)
    return found


# ------------------------------------------------------------------ measuring in the background

_WRITE = threading.Lock()  # search workers write one at a time
_QUEUE: list[tuple[dict[str, Any], dict[str, Any], Engine, AppConfig]] = []
_WAKE = threading.Condition(_LOCK)
_WORKERS: list[threading.Thread] = []


def _write(engine: Engine, work):  # noqa: ANN001, ANN202
    """Run `work(conn)` in a transaction; if another job (the daily refresh, an import) holds the database, wait and retry."""
    for attempt in range(4):
        try:
            with _WRITE, engine.begin() as conn:
                return work(conn)
        except OperationalError as exc:
            if "locked" not in str(exc) or attempt == 3:
                raise
            time.sleep(2 + 3 * attempt)
    return None


def _queue_measure(engine: Engine, cfg: AppConfig, state: dict[str, Any], result: dict[str, Any]) -> None:
    with _WAKE:
        _QUEUE.append((state, result, engine, cfg))
        while len(_WORKERS) < MEASURERS:
            worker = threading.Thread(target=_measure_loop, name=f"search-measure-{len(_WORKERS)}", daemon=True)
            _WORKERS.append(worker)
            worker.start()
        _WAKE.notify()


def _pick_job() -> tuple[dict[str, Any], dict[str, Any], Engine, AppConfig] | None:
    """(Holding _LOCK.) The newest search's first unmeasured result; a superseded search's waiting results become
    "unchecked" and stay in its list."""
    for job in [j for j in _QUEUE if j[0].get("superseded")]:
        _QUEUE.remove(job)
        if job[1]["state"] == "measuring":
            job[1]["state"] = "unchecked"
    if not _QUEUE:
        return None
    job = min(_QUEUE, key=lambda j: (-j[0]["generation"], j[1]["order"]))
    _QUEUE.remove(job)
    return job


def _next_job() -> tuple[dict[str, Any], dict[str, Any], Engine, AppConfig]:
    with _WAKE:
        while True:
            job = _pick_job()
            if job is not None:
                return job
            _WAKE.wait()


def _measure_loop() -> None:
    while True:
        state, result, engine, cfg = _next_job()
        if result["state"] != "measuring":
            continue
        _measure(engine, cfg, state["language"], state["kind"], result)


def _transcript_of(lang: str, feed_url: str, guid: str) -> list[str]:
    """The publisher's own transcript of an episode, when its feed has one."""
    from app.ingest import feeds
    from app.services import podcasts

    try:
        episode = next((e for e in feeds.parse_podcast(_page(feed_url)).episodes if e.guid == guid), None)
        for url, form in podcasts._subtitle_urls(episode) if episode else []:
            cues = podcasts._cues(_page(url), url, form)
            if len(cues) >= 5 and looks_like(lang, " ".join(c.text for c in cues[:200])):
                return [c.text for c in cues]
    except (feeds.FeedError, ValueError):
        pass
    return []


def _measure(engine: Engine, cfg: AppConfig, lang: str, kind: str, result: dict[str, Any]) -> None:
    try:
        if kind == "video":
            if not result.get("item_id"):
                result.update(state="unchecked")  # couldn't be saved: opening it adds and measures it
                return
            try:
                # strict: YouTube's machine translations don't count, the video itself must be in the language
                captions = youtube.fetch_captions(result["video_id"], lang, strict=True)
            except youtube.YouTubeError as exc:
                result.update(state="failed", error=str(exc)[:160])
                return
            if captions and not looks_like(lang, " ".join(cue.text for cue in captions.cues[:200])):
                _write(engine, lambda conn: content.set_metadata(conn, result["item_id"], other_language=True))
                result["state"] = "other_language"
                return
            if captions is not None:
                # the analysis is done before the write starts, so the database isn't held while the words are read
                content.prepare_analysis(lang, [cue.text for cue in captions.cues])
            outcome = _write(engine, lambda conn: catalog.measure(conn, result["item_id"], lang, captions, ALL_BANDS))
            result["state"] = "no_captions" if outcome == "no_captions" else "ready"
        elif kind == "podcast":
            from app.services import podcast_suggestions

            got = _transcript_of(lang, result["feed_url"], result["guid"])
            if got:
                with engine.connect() as conn:
                    result["level"] = podcast_suggestions.text_level(conn, lang, got) or result["level"]
            result["state"] = "ready" if result["level"] else "unchecked"
        else:
            try:
                doc = documents.fetch_article(result["url"])
            except documents.DocumentError as exc:
                result.update(state="failed", error=str(exc)[:160])
                return
            paragraphs = [p for section in doc.sections for p in section.paragraphs]
            if not looks_like(lang, " ".join(paragraphs)):
                result["state"] = "other_language"
                return
            content.prepare_analysis(lang, paragraphs)

            def save(conn):  # noqa: ANN001, ANN202
                item_id, _ = reading.import_document(
                    conn, cfg, lang, doc, item_type="article", source="web", source_url=result["url"]
                )
                conn.execute(
                    text("UPDATE content_items SET origin = 'scraper', status = CASE WHEN status = 'library' THEN 'candidate' ELSE status END WHERE id = :i"),
                    {"i": item_id},
                )
                content.set_metadata(conn, item_id, discovered_via=f"search: {result['title'][:80]}", site=result.get("site"),
                                     **({"image": result["image"]} if result.get("image") else {}))
                if result.get("published"):
                    conn.execute(text("UPDATE content_items SET published_at = :p WHERE id = :i AND published_at IS NULL"), {"p": result["published"], "i": item_id})
                return item_id

            result.update(item_id=_write(engine, save), state="ready")
    except Exception as exc:  # noqa: BLE001 - one bad result never breaks the others
        result.update(state="failed", error=f"{type(exc).__name__}: {exc}"[:160])


# ------------------------------------------------------------------ ranking in the background


def _load_taste(engine: Engine, state: dict[str, Any]) -> None:
    """Your taste profile, worked out off the search's path (it's cached for the suggestion lists too)."""
    from app.services import taste

    try:
        with engine.connect() as conn:
            state["taste"] = taste.profile(conn, state["language"])
    except Exception:  # noqa: BLE001 - results are ranked by relevance and level without it
        state["taste"] = False


LEVEL_FIT = {"i_plus_1": 0.9, "comfortable": 0.7, "stretch": 0.6, "too_easy": 0.25, "too_hard": 0.1}


def rank_of(result: dict[str, Any], item: dict[str, Any] | None, profile: Any) -> tuple[float | None, list[str]]:
    """How good a result is for you (None until anything is known about it): relevance × level × taste."""
    relevance = 1.0 / (1.0 + 0.06 * result["position"]) * (1.15 if result.get("also") else 1.0)
    if item is None or item.get("coverage") is None:
        if result["state"] == "measuring":
            return None, []
        fit = LEVEL_FIT.get((result.get("level") or {}).get("band"), 0.3)  # level unknown (no captions, not readable here): neither pushed up nor hidden
    else:
        fit = item.get("i1_score") or 0.0
    factor, reasons = 1.0, []
    if profile and item is not None:
        factor, reasons = profile.multiplier(
            {"type": item["type"], "creator": item.get("creator"), "site": item.get("site"),
             "duration_sec": item.get("duration_sec"), "word_count": item.get("word_count")}
        )
    return round((0.5 + 0.5 * relevance) * (0.2 + fit) * factor, 4), reasons


# ------------------------------------------------------------------ reading a search back


def snapshot(engine: Engine, search_id: str) -> dict[str, Any]:
    with _LOCK:
        state = _SEARCHES.get(search_id)
        if not state:
            raise KeyError(search_id)
        results = list(state["results"])
        providers = {name: dict(p) for name, p in state["providers"].items()}
    items = _items(engine, [r["item_id"] for r in results if r.get("item_id")])
    saved = _saved_playlists(engine, state["language"], [r["playlist_id"] for r in results if r.get("playlist_id")])
    profile = state.get("taste") or None
    out = []
    for result in results:
        item = items.get(result.get("item_id")) if result.get("item_id") else None
        entry_state = result["state"]
        if item is not None and entry_state == "ready" and item["analysis_status"] in ("queued", "running", "pending") and item["coverage"] is None:
            entry_state = "measuring"  # imported, still being analysed
        rank, reasons = rank_of({**result, "state": entry_state}, item, profile)
        entry = {
            "key": result["key"], "provider": result["provider"], "also": result.get("also", []), "position": result["position"],
            "state": entry_state, "error": result["error"], "title": result["title"], "url": result.get("url"),
            "site": result.get("site"), "image": result.get("image"), "snippet": result.get("snippet"),
            "video_id": result.get("video_id"), "channel": result.get("channel"), "duration_sec": result.get("duration_sec"),
            "playlist_id": result.get("playlist_id"), "video_count": result.get("video_count"),
            "thumbnail_video": result.get("thumbnail_video"), "saved": result.get("playlist_id") in saved,
            "lists": saved.get(result.get("playlist_id") or "", []),
            "published": result.get("published"), "feed_url": result.get("feed_url"), "guid": result.get("guid"), "level": result.get("level"),
            "word_count": result.get("word_count"),
            "item": None, "rank": rank, "pick": entry_state == "ready" and (result.get("level") or {}).get("band") in PICK_BANDS, "reasons": reasons,
        }
        if item is not None:
            meta = item["metadata"] or {}
            entry["item"] = {
                "id": item["id"], "type": item["type"], "kind": "video" if kind_is_video(item["type"]) else "reading",
                "title": item["title"], "creator": item["creator"], "source": item["source"], "external_id": item["external_id"],
                "duration_sec": item["duration_sec"], "word_count": item["word_count"], "coverage": item["coverage"],
                "band": item["band"], "estimated": bool(item["estimated"]), "expected_unknown": item["expected_unknown"],
                "image": meta.get("image") or result.get("image"), "site": meta.get("site") or result.get("site"),
                "watched": bool(item["watched"]), "speech_wpm": item["speech_wpm"],
            }
            entry["pick"] = (
                entry_state == "ready" and item["band"] in PICK_BANDS and not item["estimated"] and not item["watched"]
                and rank is not None and rank >= 0.45
            )
        out.append(entry)
    pending = sum(1 for e in out if e["state"] == "measuring")
    running = [name for name, p in providers.items() if p["state"] == "running"]
    now = time.monotonic()
    return {
        "id": state["id"], "language": state["language"], "kind": state["kind"], "query": state["query"], "also_searched": state["also"],
        "results": out, "pending": pending, "running": len(running),
        "providers": [
            {
                "name": name, "label": PROVIDER_NAMES.get(name, name), "state": p["state"], "error": p["error"],
                "count": p["count"], "more": p["more"], "ms": p["ms"],
                "slow": p["state"] == "running" and now - p["since"] > SLOW_SECONDS,
            }
            for name, p in providers.items()
        ],
        "exhausted": not running and not any(p["more"] for p in providers.values()),
        "ranked": state.get("taste") is not None,
        "timing": {"first_result_ms": state["first_result_ms"], "elapsed_ms": round((now - state["started"]) * 1000)},
    }


def _saved_playlists(engine: Engine, lang: str, playlist_ids: list[str]) -> dict[str, list[str]]:
    """The saved playlists among these, each with the lists it's on (Watch later, Favourites)."""
    if not playlist_ids:
        return {}
    from app.services import playlists

    with engine.connect() as conn:
        return playlists.saved_lists(conn, lang, playlist_ids)


def _items(engine: Engine, item_ids: list[int]) -> dict[int, dict[str, Any]]:
    """The results' items in one query: level, analysis, whether you've watched or read it."""
    if not item_ids:
        return {}
    ids = ",".join(str(int(i)) for i in dict.fromkeys(item_ids))
    with engine.connect() as conn:
        rows = conn.execute(
            text(
                f"SELECT {content._ITEM_COLUMNS}, cs.i1_score, {content.WATCHED_SQL} {content._ITEM_FROM} WHERE ci.id IN ({ids})"
            )
        ).all()
    out = {}
    for row in rows:
        item = content._item(row[:-2])
        item["i1_score"], item["watched"] = row[-2], bool(row[-1])
        item["site"] = (item["metadata"] or {}).get("site")
        out[item["id"]] = item
    return out


def kind_is_video(item_type: str) -> bool:
    return item_type in content.WATCH_TYPES
