"""Sources the app finds by itself, so nothing has to be added to config/sources.yaml when something new appears on the web.

config/sources.yaml is only where a language starts. Every run also
  searches   the news for topics: yours, the language's, and what people there look up today (Google's daily trends).
             What it finds is read like any feed's articles, whichever site it's on; so are Wikipedia's most-read pages
  hunts      for sites to follow. A site comes up in that search, is linked from an article that suited you, or is one
             you read. If it offers a feed (its page names it), is in the language and was updated lately, it's on trial
  judges     a site on trial by its articles, like every feed: near your level, it's read more and more; off it, seldom
             (discover.py worth_reading); and one that never fits or has gone silent is retired, tried again after
             RETRY_DAYS and otherwise left alone. A feed of sources.yaml that stops answering rests the same way.
Found sites are rows of `content_sources` (kind 'rss', origin 'discovered'): listed under Settings → New content, where
each can be switched off, and synced, so every device reads what one of them found.

Only what a site allows is asked for: its robots.txt is read first, and only public addresses are (never this computer
or the home network, wherever a page links to). Only search words leave the device.
"""

from __future__ import annotations

import html
import ipaddress
import json
import re
import socket
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timedelta
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import parse_qs, quote_plus, urljoin, urlparse
from urllib.robotparser import RobotFileParser

import httpx
from sqlalchemy import Connection, text

from app.ingest import feeds
from app.languages import registry
from app.languages.detect import looks_like
from app.timeutil import from_iso, to_iso, utc_now

HUNT_PER_RUN = 6  # new sites looked at in a run
SITES_MAX = 60  # found sites followed per language; beyond it the least fitting one makes room
FRESH_DAYS = 90  # a feed with nothing newer is a site that has stopped
MIN_ENTRIES = 3
LOOKED_KEPT = 600  # sites looked at and not taken: not asked again for a while
LOOK_AGAIN_DAYS = 45
RETRY_DAYS = 60  # a retired site gets another chance: your level moves, sites change
FAILS_REST = 3  # failures in a row before a feed rests: 1, 2, 4 … 14 days
FAILS_RETIRED = 8
RETIRE_TRIES, RETIRE_RATE = 12, 0.1
TRIAL_SHARE = 1 / 3  # at most this share of a run's articles comes from sites still on trial
PAGE_BYTES = 1_500_000
MIN_LINKED = 8  # a site without a feed is followed by its front page when that links to this many articles
DISMISSED_OUT = 3  # articles of a found site put away or disliked, with none opened, and it's retired

# Not sites of their own to follow: platforms, aggregators, shops and social networks
SKIP_HOSTS = (
    "google.", "bing.com", "msn.com", "yahoo.", "youtube.com", "youtu.be", "facebook.com", "instagram.com", "twitter.com",
    "x.com", "t.co", "tiktok.com", "linkedin.com", "pinterest.", "reddit.com", "whatsapp.com", "t.me", "telegram.", "vk.com",
    "threads.net", "bsky.app", "discord.", "wikipedia.org", "wikimedia.org", "wikidata.org", "amazon.", "ebay.", "apple.com",
    "microsoft.com", "spotify.com", "patreon.com", "paypal.", "github.com", "gravatar.com", "wordpress.org", "wix.com",
    "blogger.com", "doubleclick.", "archive.org", "archive.ph", "bit.ly", "goo.gl", "creativecommons.org", "cookiebot.com",
)


@dataclass
class Found:
    """A page a search (or a link) led to."""

    url: str
    title: str
    site: str | None = None
    published: str | None = None


# ------------------------------------------------------------------ reaching the web


class NotAllowed(feeds.FeedError):
    """An address the app must not ask for: not on the public internet, or the site says no to programs."""


def _public(host: str) -> bool:
    try:
        addresses = {info[4][0] for info in socket.getaddrinfo(host, None)}
    except OSError:
        return False
    return bool(addresses) and all(ipaddress.ip_address(a.split("%")[0]).is_global for a in addresses)


def _guard(request: httpx.Request) -> None:
    """Runs for every request, so also for each address a site redirects to."""
    if request.url.scheme not in ("http", "https") or not _public(request.url.host):
        raise NotAllowed("not a public web address")


def get_page(url: str, timeout: float = 12) -> tuple[str, str]:
    """(final address, text) of a page on the public web, at most PAGE_BYTES of it. Raises FeedError."""
    try:
        with httpx.Client(headers={"User-Agent": feeds.USER_AGENT}, timeout=timeout, follow_redirects=True,
                          event_hooks={"request": [_guard]}) as client, client.stream("GET", url) as response:
            if response.status_code != 200:
                raise feeds.FeedError(f"{url} answered {response.status_code}")
            body = b""
            for chunk in response.iter_bytes():
                body += chunk
                if len(body) > PAGE_BYTES:
                    break
            return str(response.url), body.decode(response.encoding or "utf-8", errors="replace")
    except (httpx.HTTPError, httpx.InvalidURL, UnicodeError, LookupError) as exc:
        raise feeds.FeedError(f"couldn't fetch {url}: {exc}") from exc


def allowed(robots: str, url: str) -> bool:
    rules = RobotFileParser()
    rules.parse(robots.splitlines())
    return rules.can_fetch("LingoOS", url)


def market_of(conn: Connection, lang: str) -> str:
    """The region whose news and trends are asked, from the variety you chose: pt-BR, zh-TW."""
    variant = conn.execute(text("SELECT variant FROM languages WHERE code = :c"), {"c": lang}).scalar()
    return registry.spec(lang).variant(variant).locale


# ------------------------------------------------------------------ searching


def _tag(item: str, name: str) -> str:
    found = re.search(rf"<{name}\b[^>]*>(.*?)</{name}>", item, re.S)
    value = re.sub(r"^<!\[CDATA\[(.*)\]\]>$", r"\1", found[1].strip(), flags=re.S) if found else ""
    return html.unescape(re.sub(r"<[^>]+>", "", html.unescape(value))).strip()


def parse_news(xml: str) -> list[Found]:
    """Bing News' RSS: each link is wrapped in its click tracker, the article's address is the `url` parameter."""
    out = []
    for item in re.findall(r"<item>(.*?)</item>", xml, re.S):
        link = _tag(item, "link")
        url = (parse_qs(urlparse(link).query).get("url") or [link])[0]
        if url.startswith(("http://", "https://")) and (title := _tag(item, "title")):
            out.append(Found(url, title, _tag(item, "News:Source") or None, iso_date(_tag(item, "pubDate"))))
    return out


def news(market: str, query: str) -> list[Found]:
    """The newest articles about something, from any site (Bing News, no key)."""
    lang, _, country = market.partition("-")
    _, xml = get_page(
        f"https://www.bing.com/news/search?q={quote_plus(query)}&format=rss&setlang={lang}&mkt={market}&cc={country}&adlt=strict"
    )
    return parse_news(xml)


def parse_trends(xml: str) -> tuple[list[str], list[Found]]:
    """What a country looks up today, and the articles Google lists with it."""
    terms, pages = [], []
    for item in re.findall(r"<item>(.*?)</item>", xml, re.S):
        if title := _tag(item, "title"):
            terms.append(title)
        for piece in re.findall(r"<ht:news_item>(.*?)</ht:news_item>", item, re.S):
            url = _tag(piece, "ht:news_item_url")
            if url.startswith(("http://", "https://")):
                pages.append(Found(url, _tag(piece, "ht:news_item_title"), _tag(piece, "ht:news_item_source") or None))
    return terms, pages


def trends(market: str) -> tuple[list[str], list[Found]]:
    return parse_trends(get_page(f"https://trends.google.com/trending/rss?geo={market.split('-')[-1]}")[1])


def most_read(lang: str) -> list[Found]:
    """The pages people read most on this language's Wikipedia the day before yesterday (the newest that's always out)."""
    from app.services.search import WIKI_AGENT

    day = utc_now() - timedelta(days=2)
    try:
        response = httpx.get(f"https://api.wikimedia.org/feed/v1/wikipedia/{lang}/featured/{day:%Y/%m/%d}",
                             headers={"User-Agent": WIKI_AGENT}, timeout=12, follow_redirects=True)
        response.raise_for_status()
        pages = (response.json().get("mostread") or {}).get("articles") or []
    except (httpx.HTTPError, ValueError) as exc:
        raise feeds.FeedError(f"Wikipedia: {exc}") from exc
    return [
        Found(p["content_urls"]["desktop"]["page"], p.get("titles", {}).get("normalized") or p["title"].replace("_", " "), "Wikipedia")
        for p in pages if p.get("type") == "standard" and p.get("content_urls")
    ]


@dataclass
class Web:
    """Everything that touches the network here, replaceable in tests."""

    page: Callable[[str], tuple[str, str]] = get_page
    news: Callable[[str, str], list[Found]] = news
    trends: Callable[[str], tuple[list[str], list[Found]]] = trends
    most_read: Callable[[str], list[Found]] = most_read


# ------------------------------------------------------------------ a site's feed


def host_of(url: str) -> str:
    return (urlparse(url).hostname or "").lower().removeprefix("www.").removeprefix("m.")


def avoided(url: str, avoid: list[str]) -> bool:
    """A site of config/sources.yaml's `avoid_sites` (tabloids and gossip), or a part of one."""
    host = host_of(url)
    return any(host == site or host.endswith(f".{site}") for site in avoid)


def followable(url: str) -> bool:
    host = host_of(url)
    return bool(host) and "." in host and not any(host.startswith(s) or f".{s}" in f".{host}" for s in SKIP_HOSTS)


_LINK_TAG = re.compile(r"<link\b[^>]*>", re.I)
_ATTR = re.compile(r"([a-z-]+)\s*=\s*(\"[^\"]*\"|'[^']*'|[^\s>]+)", re.I)
_ANCHOR = re.compile(r"<a\b[^>]*?\bhref\s*=\s*[\"'](https?://[^\"'#\s]+)", re.I)


def feed_links(page: str, base: str) -> list[str]:
    """The feeds a page says it has (<link rel="alternate" type="application/rss+xml">), the main one first."""
    out = []
    for tag in _LINK_TAG.findall(page[:400_000]):
        attrs = {k.lower(): html.unescape(v.strip("\"'")) for k, v in _ATTR.findall(tag)}
        if "alternate" not in attrs.get("rel", "").lower() or not re.search(r"(rss|atom)\+xml", attrs.get("type", ""), re.I):
            continue
        url = urljoin(base, attrs.get("href", ""))
        if url.startswith(("http://", "https://")) and url not in out and not re.search(r"comment", url + attrs.get("title", ""), re.I):
            out.append(url)
    return sorted(out, key=len)


def outbound(page: str, base: str) -> list[str]:
    """Other sites a page links to, one page of each."""
    own = host_of(base)
    out: dict[str, str] = {}
    for url in _ANCHOR.findall(page):
        url = html.unescape(url)
        host = host_of(url)
        if followable(url) and own not in host and host not in own:
            out.setdefault(host, url)
    return list(out.values())


def iso_date(value: str | None) -> str | None:
    """A feed's date (RSS or Atom style) as the app stores dates; None when there's none, or it's in the future."""
    if not value:
        return None
    try:
        when: datetime = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        try:
            when = from_iso(value)
        except ValueError:
            return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=utc_now().tzinfo)
    return to_iso(when) if when <= utc_now() + timedelta(days=1) else None


def inspect(lang: str, url: str, web: Web) -> dict[str, Any] | None:
    """The feed of the site a page is on, if it's worth a trial: offered by the site, in the language, still updated."""
    root = "{0.scheme}://{0.netloc}".format(urlparse(url))
    try:
        robots = web.page(f"{root}/robots.txt")[1]
    except NotAllowed:
        return None
    except feeds.FeedError:
        robots = ""
    candidates: list[str] = []
    front: tuple[str, str, str] | None = None
    has_feed = False
    for page_url in dict.fromkeys((root + "/", url)):  # the front page names the site's main feed; an article's page may too
        if not allowed(robots, page_url):
            continue
        try:
            final, page = web.page(page_url)
        except feeds.FeedError:
            continue
        front = front or (page_url, final, page)
        candidates = feed_links(page, final)
        if candidates:
            break
    for feed_url in candidates[:3]:
        if host_of(feed_url) == host_of(url) and not allowed(robots, feed_url):
            continue
        try:
            xml = web.page(feed_url)[1]
            entries = feeds.parse_feed(xml)
        except feeds.FeedError:
            continue
        has_feed = has_feed or bool(entries)
        if len(entries) < MIN_ENTRIES or not looks_like(lang, " . ".join(e.title for e in entries[:25])):
            continue
        dates = [d for e in entries if (d := iso_date(e.published))]
        if not dates or utc_now() - from_iso(max(dates)) > timedelta(days=FRESH_DAYS):
            continue
        named = re.search(r"<title[^>]*>(.*?)</title>", xml, re.S)
        return {"url": feed_url, "name": site_name(_tag(named[0], "title") if named else "", host_of(url)), "site": host_of(url)}
    if front and not has_feed and front[0] == root + "/":  # no feed: its front page says what's new
        links = [e for e in feeds.page_entries(front[2], front[1]) if allowed(robots, e.url)]
        titles = [e.title for e in links]
        if len(links) >= MIN_LINKED and looks_like(lang, " . ".join(titles[:40])):
            return {"url": front[1], "name": host_of(url), "site": host_of(url)}
    return None


NOT_A_NAME = re.compile(r"(?:rss|feed|home|homepage|startseite|portada|inicio|accueil|news|noticias|latest)\b", re.I)  # what feeds call themselves


def site_name(title: str, host: str) -> str:
    """A short name from a feed's title: "GEO - Aktuelle Artikel" → "GEO"; a slogan → the site's address."""
    first = re.split(r"\s+[-–—|·:»]\s+|\s*[|»]\s*", title.strip())[0].strip()
    return first if 2 <= len(first) <= 40 and not NOT_A_NAME.match(first) else host


# ------------------------------------------------------------------ the sites followed


def followed(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """The sites found so far that are switched on, shaped like the feeds of sources.yaml."""
    rows = conn.execute(
        text("SELECT name, target, config_json FROM content_sources WHERE language_code = :l AND kind = 'rss' "
             "AND origin = 'discovered' AND enabled = 1 ORDER BY id"), {"l": lang},
    ).all()
    out = []
    for name, url, config in rows:
        about = json.loads(config or "{}").get("about")
        out.append({"name": name, "url": url, "found": True, **({"about": about} if about else {})})
    return out


def follow(conn: Connection, lang: str, site: dict[str, Any], via: str) -> bool:
    config = {"via": via, "site": site["site"], "found_at": to_iso(utc_now()), **({"about": site["about"]} if site.get("about") else {})}
    return bool(conn.execute(
        text("INSERT INTO content_sources (language_code, kind, name, target, origin, enabled, fetch_every_hours, config_json) "
             "VALUES (:l, 'rss', :n, :t, 'discovered', 1, 24, :c) ON CONFLICT(kind, target) DO NOTHING"),
        {"l": lang, "n": site["name"], "t": site["url"], "c": json.dumps(config, ensure_ascii=False)},
    ).rowcount)


def rate(tally: dict[str, Any]) -> float:
    return (tally.get("kept", 0) + 1) / (tally.get("tried", 0) + 2)


def resting(tally: dict[str, Any]) -> bool:
    until = tally.get("rest_until")
    return bool(until) and from_iso(until) > utc_now()


def answered(tally: dict[str, Any], ok: bool) -> None:
    """Note whether a feed answered; one that keeps failing rests, longer each time."""
    if ok:
        tally.pop("fails", None)
        tally.pop("rest_until", None)
        return
    tally["fails"] = tally.get("fails", 0) + 1
    if tally["fails"] >= FAILS_REST:
        tally["rest_until"] = to_iso(utc_now() + timedelta(days=min(14, 2 ** (tally["fails"] - FAILS_REST))))


def tend(conn: Connection, lang: str, tallies: dict[str, dict[str, Any]]) -> dict[str, int]:
    """Retire found sites that never fit or have stopped answering, and give retired ones another chance in time.
    A site you switched off yourself stays off: only ones marked `retired_at` come back."""
    out = {"retired": 0, "returned": 0}
    rows = conn.execute(
        text("SELECT id, target, enabled, config_json FROM content_sources WHERE language_code = :l AND kind = 'rss' AND origin = 'discovered'"),
        {"l": lang},
    ).all()
    unwanted = {r[0] for r in conn.execute(
        text("SELECT cs.target FROM content_sources cs JOIN content_items ci ON ci.language_code = cs.language_code AND ci.type = 'article' "
             "AND json_extract(ci.metadata_json, '$.discovered_via') = 'feed: ' || cs.name "
             "WHERE cs.language_code = :l AND cs.kind = 'rss' AND cs.origin = 'discovered' AND cs.enabled = 1 GROUP BY cs.id "
             "HAVING SUM(ci.status = 'dismissed' OR COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') = 'dislike') >= :n "
             "AND SUM(ci.last_opened_at IS NOT NULL AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike') = 0"),
        {"l": lang, "n": DISMISSED_OUT},
    )}

    def switch(row_id: int, url: str, config: dict[str, Any], on: bool) -> None:
        config = {k: v for k, v in config.items() if k != "retired_at"} | ({} if on else {"retired_at": to_iso(utc_now())})
        conn.execute(text("UPDATE content_sources SET enabled = :e, config_json = :c WHERE id = :i"),
                     {"e": int(on), "c": json.dumps(config, ensure_ascii=False), "i": row_id})
        if on:
            tallies.pop(url, None)

    active = []
    for row_id, url, enabled, raw in rows:
        config, tally = json.loads(raw or "{}"), tallies.get(url, {})
        if enabled:
            misfit = tally.get("tried", 0) >= RETIRE_TRIES and rate(tally) < RETIRE_RATE
            if misfit or url in unwanted or tally.get("fails", 0) >= FAILS_RETIRED:
                switch(row_id, url, config, False)
                out["retired"] += 1
            else:
                active.append((rate(tally), row_id, url, config))
        elif config.get("retired_at") and utc_now() - from_iso(config["retired_at"]) > timedelta(days=RETRY_DAYS):
            switch(row_id, url, config, True)
            out["returned"] += 1
    for _rate, row_id, url, config in sorted(active, key=lambda a: a[:2])[: max(0, len(active) - SITES_MAX)]:
        switch(row_id, url, config, False)
        out["retired"] += 1
    return out


def known_hosts(conn: Connection, lang: str, configured: list[dict[str, Any]]) -> set[str]:
    rows = conn.execute(text("SELECT target, json_extract(config_json, '$.site') FROM content_sources WHERE language_code = :l AND kind = 'rss'"),
                        {"l": lang}).all()
    return {host_of(f["url"]) for f in configured} | {host_of(t) for t, _ in rows} | {s for _, s in rows if s}


def read_sites(conn: Connection, lang: str, limit: int = 12) -> list[str]:
    """A page of each site you read yourself (opened for a while, liked or added), the newest first."""
    rows = conn.execute(
        text("SELECT ci.source_url FROM content_items ci WHERE ci.language_code = :l AND ci.type = 'article' AND ci.source_url LIKE 'http%' "
             "AND (ci.origin = 'user_added' OR json_extract(ci.metadata_json, '$.opinion') = 'like' OR ci.progress >= 0.5) "
             "AND COALESCE(json_extract(ci.metadata_json, '$.opinion'), '') <> 'dislike' "
             "ORDER BY COALESCE(ci.last_opened_at, ci.added_at) DESC LIMIT 60"), {"l": lang},
    ).all()
    sites: dict[str, str] = {}
    for (url,) in rows:
        if followable(url):
            sites.setdefault(host_of(url), url)
    return list(sites.values())[:limit]


def fitting_pages(conn: Connection, lang: str, limit: int = 3) -> list[str]:
    """Articles that suited you, to follow their links to other sites: yours first, then finds at your level."""
    rows = conn.execute(
        text("SELECT ci.source_url FROM content_items ci JOIN content_scores cs ON cs.content_item_id = ci.id "
             "WHERE ci.language_code = :l AND ci.type = 'article' AND ci.source_url LIKE 'http%' "
             "AND cs.band IN ('i_plus_1', 'comfortable') ORDER BY (ci.last_opened_at IS NOT NULL) DESC, RANDOM() LIMIT 40"), {"l": lang},
    ).all()
    return [url for (url,) in rows if followable(url)][:limit]
