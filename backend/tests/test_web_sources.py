"""Sources and podcasts the app finds by itself: nothing here touches the network."""

from __future__ import annotations

import json
from datetime import timedelta
from email.utils import format_datetime

import pytest
from sqlalchemy import text

from app.ingest import feeds
from app.services import discover, podcast_finder, web_sources
from app.timeutil import to_iso, utc_now

@pytest.fixture
def db(client):  # noqa: ANN001, ANN201
    return client.app.state.engine


GERMAN = ["Der Wald ist im Winter ganz still und schön", "Warum die Bäume so alt werden können", "Ein Tag auf dem Markt mit der Familie",
          "Was wir über das Wetter noch nicht wissen", "Die Stadt baut eine neue Brücke über den Fluss"]
ENGLISH = ["The forest is very quiet in the winter", "Why the trees can grow so old", "A day at the market with the family", "What we do not know about the weather"]


def rss(titles: list[str], host: str = "blog.example.de", days: float = 1) -> str:
    when = format_datetime(utc_now() - timedelta(days=days))
    items = "".join(f"<item><title>{t}</title><link>https://{host}/{n}</link><pubDate>{when}</pubDate></item>" for n, t in enumerate(titles))
    return f"<rss><channel><title>Mein Blog</title>{items}</channel></rss>"


FRONT = '<html><head><link rel="alternate" type="application/rss+xml" title="Kommentare" href="/comments/feed"><link rel="alternate" type="application/rss+xml" href="/feed"></head></html>'


def site(pages: dict[str, str]) -> web_sources.Web:
    def page(url: str) -> tuple[str, str]:
        if url not in pages:
            raise feeds.FeedError(f"{url} answered 404")
        return url, pages[url]

    return web_sources.Web(page=page, news=lambda m, q: [], trends=lambda m: ([], []), most_read=lambda lang: [])


def test_a_living_site_in_the_language_is_taken_and_others_are_not() -> None:
    root = "https://blog.example.de"
    good = {f"{root}/": FRONT, f"{root}/feed": rss(GERMAN)}
    assert web_sources.inspect("de", f"{root}/artikel", site(good)) == {"url": f"{root}/feed", "name": "Mein Blog", "site": "blog.example.de"}
    assert web_sources.inspect("de", f"{root}/artikel", site({**good, f"{root}/feed": rss(ENGLISH)})) is None  # another language
    assert web_sources.inspect("de", f"{root}/artikel", site({**good, f"{root}/feed": rss(GERMAN, days=200)})) is None  # has stopped
    assert web_sources.inspect("de", f"{root}/artikel", site({**good, f"{root}/robots.txt": "User-agent: *\nDisallow: /"})) is None  # says no


PAGE = "<html><head><title>Startseite</title></head><body>" + "".join(
    f'<a href="/{n}-ein-tag-im-wald.html">{t} und noch mehr davon</a>' for n, t in enumerate(GERMAN * 2)) + "</body></html>"


def test_a_site_without_a_feed_is_followed_by_its_front_page() -> None:
    root = "https://leicht.example.de"
    # some pages name themselves as a feed that isn't one (nachrichtenleicht.de does)
    odd = PAGE.replace("<head>", '<head><link rel="alternate" type="application/rss+xml" href="/">')
    for page in (PAGE, odd):
        assert web_sources.inspect("de", f"{root}/a", site({f"{root}/": page})) == {"url": f"{root}/", "name": "leicht.example.de", "site": "leicht.example.de"}
    assert web_sources.inspect("es", f"{root}/a", site({f"{root}/": PAGE})) is None  # another language
    entries = feeds.read_source(PAGE, f"{root}/")
    assert len(entries) == 10 and entries[0].url == f"{root}/0-ein-tag-im-wald.html"
    with pytest.raises(feeds.FeedError):
        feeds.read_source("not a feed at all", root)


def test_a_found_site_whose_articles_you_keep_putting_away_is_dropped(db) -> None:
    root = "https://blog.example.de"
    web = site({f"{root}/": FRONT, f"{root}/feed": rss(GERMAN)})
    assert discover.hunt(db, "de", [], web, [f"{root}/a"], {}) == ["Mein Blog"]
    with db.begin() as conn:
        for n in range(3):
            assert web_sources.tend(conn, "de", {})["retired"] == 0
            conn.execute(text("INSERT INTO content_items (language_code, type, title, origin, source, external_id, status, metadata_json) "
                              "VALUES ('de', 'article', :t, 'scraper', 'web', :t, 'dismissed', :m)"),
                         {"t": f"Text {n}", "m": json.dumps({"discovered_via": "feed: Mein Blog"})})
        assert web_sources.tend(conn, "de", {})["retired"] == 1


def test_sites_come_from_your_topics_and_never_from_tabloids(db) -> None:
    def news(_market: str, query: str) -> list[web_sources.Found]:
        host = "promi" if query == "Ein Star" else "garten"
        return [web_sources.Found(f"https://{host}.example.de/a", "Titel"), web_sources.Found("https://www.klatsch.example/a", "Klatsch")]

    web = web_sources.Web(page=site({}).page, news=news, trends=lambda m: (["Ein Star"], []), most_read=lambda lang: [])
    out, terms, pages = discover._open_web("de", "de-DE", {"native_topics": ["Garten"]}, web, {}, 0, {"errors": []}, ["klatsch.example"])
    assert terms == ["Ein Star"] and pages == ["https://garten.example.de/a"]
    assert {e.url for e in out[0]["entries"]} == {"https://garten.example.de/a", "https://promi.example.de/a"}  # read, but not followed


def test_this_weeks_uploads_are_found_dated_and_measured_first(db, cfg) -> None:
    from app.ingest import youtube
    from app.services import catalog

    asked: list[str] = []

    def recent(query: str, _n: int) -> list[youtube.Listing]:
        asked.append(query)
        return [youtube.Listing("new00000001", "Ein Tag im Wald", "Waldkanal", 600, None),
                youtube.Listing("new00000002", "The best places to visit in the forest", "Travel", 600, None),
                youtube.Listing("new00000003", "Kurz", "Waldkanal", 20, None)]

    fetchers = discover.Fetchers(recent=recent, pause=lambda s: None)
    stats = {"errors": [], "seen": 0, "catalogued": 0}
    spec = {"native_topics": ["Natur"], "native_searches": ["{topic} Doku"], "searches": ["Deutsch lernen {level} {topic}"], "topics": ["Alltag"]}
    with db.begin() as conn:
        conn.execute(text("INSERT INTO content_items (language_code, type, title, origin, source, external_id, status) "
                          "VALUES ('de', 'youtube', 'Alt', 'scraper', 'youtube', 'old00000001', 'candidate')"))
    settings = {"min_minutes": 3, "max_minutes": 45}
    assert discover._recent_uploads(db, "de", spec, settings, stats, fetchers, {}, 0, lambda f, m: None, "A2") is False
    assert len(asked) == 2 and asked[1] == "Deutsch lernen A2 Alltag"  # below B2, one of them for learners
    assert stats["recent"] == 1
    with db.connect() as conn:
        when = conn.execute(text("SELECT published_at FROM content_items WHERE external_id = 'new00000001'")).scalar()
        assert when and conn.execute(text("SELECT COUNT(*) FROM content_items WHERE source = 'youtube'")).scalar() == 2
        assert [v for _i, v, _t in catalog.to_measure(conn, "de", 2)] == ["new00000001", "old00000001"]


def test_only_the_public_web_is_asked() -> None:
    for url in ("http://localhost/x", "http://127.0.0.1:8787/api", "http://192.168.1.1/"):
        with pytest.raises(feeds.FeedError):
            web_sources.get_page(url)
    assert not web_sources.followable("https://www.youtube.com/watch") and web_sources.followable("https://blog.example.de/a")


def test_a_site_that_came_up_in_a_search_is_followed_once_and_retired_when_it_never_fits(db) -> None:
    root = "https://blog.example.de"
    web = site({f"{root}/": FRONT, f"{root}/feed": rss(GERMAN)})
    history: dict = {}
    assert discover.hunt(db, "de", [], web, [f"{root}/artikel"], history) == ["Mein Blog"]
    assert discover.hunt(db, "de", [], web, [f"{root}/anderer"], history) == []
    with db.begin() as conn:
        assert [f["url"] for f in web_sources.followed(conn, "de")] == [f"{root}/feed"]
        history[f"{root}/feed"] = {"tried": 20, "kept": 0}
        assert web_sources.tend(conn, "de", history)["retired"] == 1
        assert web_sources.followed(conn, "de") == []
        # weeks later it gets another chance; one switched off by hand doesn't
        conn.execute(text("UPDATE content_sources SET config_json = json_set(config_json, '$.retired_at', :at)"), {"at": to_iso(utc_now() - timedelta(days=61))})
        assert web_sources.tend(conn, "de", history)["returned"] == 1
        conn.execute(text("UPDATE content_sources SET enabled = 0"))
        assert web_sources.tend(conn, "de", history)["returned"] == 0


def test_a_feed_that_stops_answering_rests_longer_each_time() -> None:
    tally: dict = {}
    for _ in range(2):
        web_sources.answered(tally, False)
    assert not web_sources.resting(tally)
    web_sources.answered(tally, False)
    assert web_sources.resting(tally)
    web_sources.answered(tally, True)
    assert not web_sources.resting(tally) and "fails" not in tally


def podcast(title: str, days: float, language: str = "de") -> str:
    when = format_datetime(utc_now() - timedelta(days=days))
    items = "".join(
        f"<item><title>{t}</title><guid>{title}-{n}</guid><pubDate>{when}</pubDate><itunes:duration>900</itunes:duration>"
        f'<enclosure url="https://cdn.example/{n}.mp3" type="audio/mpeg" length="1000"/></item>' for n, t in enumerate(GERMAN)
    )
    return (f'<rss xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"><channel><title>{title}</title><language>{language}</language>'
            f"<itunes:author>{title} Team</itunes:author><description>{' '.join(GERMAN)}</description>{items}</channel></rss>")


class Directory:
    """Apple's directory with three shows: a new one, one that stopped, one in English."""

    SHOWS = {"Der Neue": "https://neu.example.de/f", "Der Alte": "https://alt.example.de/f", "Nur Englisch": "https://en.example.com/f"}

    def get(self, url: str, params: dict | None = None, **_kw):  # noqa: ANN201
        class Answer:
            status_code = 200

            def __init__(self, data: dict) -> None:
                self.data = data

            def raise_for_status(self) -> None: ...

            def json(self) -> dict:
                return self.data

        if (params or {}).get("entity") == "podcastEpisode":
            return Answer({"results": [
                {"feedUrl": feed, "episodeUrl": "https://cdn.example/0.mp3", "trackName": GERMAN[0], "episodeGuid": f"{name}-0", "collectionName": name,
                 "artistName": f"{name} Team", "releaseDate": to_iso(utc_now() - timedelta(days=1)), "trackTimeMillis": 900000} for name, feed in self.SHOWS.items()]})
        return Answer({"results": [], "feed": {}})


def fetch(url: str) -> str:
    return {"https://neu.example.de/f": podcast("Der Neue", 1), "https://alt.example.de/f": podcast("Der Alte", 400),
            "https://en.example.com/f": podcast("Nur Englisch", 1, "fr")}[url]


def test_new_episodes_of_shows_you_dont_follow_turn_up_by_themselves(db, monkeypatch) -> None:
    monkeypatch.setattr(podcast_finder, "get_profile", lambda conn, lang: {"level": "B1"})
    found = podcast_finder.explore(db, "de", ["Reisen"], fetch=fetch, http=Directory())
    assert found["shows"] == ["Der Neue"] and found["added"] == podcast_finder.EPISODES
    assert podcast_finder.explore(db, "de", ["Reisen"], fetch=fetch, http=Directory())["added"] == 0  # once a day
    with db.connect() as conn:
        assert conn.execute(text("SELECT subscribed, json_extract(metadata_json, '$.found') FROM collections")).one() == (0, 1)
        assert conn.execute(text("SELECT DISTINCT origin, status FROM content_items")).all() == [("scraper", "candidate")]


def test_an_episode_found_by_searching_can_be_opened_even_when_its_feed_dropped_it(db) -> None:
    [episode, *_] = podcast_finder.episode_search("Wald", "de", http=Directory())
    item = podcast_finder.add_episode(db, "de", episode["feed_url"], episode["guid"], episode, fetch=fetch)
    assert item["type"] == "podcast_episode" and item["status"] == "library"
    old = podcast_finder.add_episode(db, "de", episode["feed_url"], "weg", {**episode, "guid": "weg", "audio_url": "https://cdn.example/weg.mp3", "title": "Früher"}, fetch=fetch)
    assert old["title"] == "Früher"
    assert json.dumps(old)  # an item like any other


def test_a_story_in_three_languages_keeps_its_own(monkeypatch) -> None:
    import trafilatura

    from app.ingest import documents

    line = '<div class="level1-txt def"><h3>{}</h3></div><div class="level1-txt l1"><h3>{}</h3></div>'
    page = '<h1><span class="def">Gefühle</span><span class="l1">Feelings</span></h1><img src="/images/0001/01.jpg">' + "".join(
        line.format(de, en) for de, en in (("Ich bin froh.", "I am happy."), ("Ich bin müde.", "I am tired."), ("Ich lache.", "I laugh.")))
    monkeypatch.setattr(trafilatura, "fetch_url", lambda url: page)
    story = documents.fetch_article("https://www.storybookscanada.ca/stories/de/0001/")
    assert (story.title, story.sections[0].paragraphs) == ("Gefühle", ["Ich bin froh.", "Ich bin müde.", "Ich lache."])
    listing = '<a href="/stories/de/0001/"><img src="x.jpg"></a><a href="/stories/de/0001/"><h3>Gefühle</h3></a><a href="/stories/de/level1">Level 1</a>'
    assert [(e.title, e.url[-9:]) for e in feeds.page_entries(listing, "https://www.storybookscanada.ca/stories/de/", r"/stories/de/\d{4}/")] == [("Gefühle", "/de/0001/")]


def test_half_of_an_early_learners_articles_come_from_sources_for_learners(db, cfg, monkeypatch) -> None:
    from app.ingest.documents import Document, Section

    made = {"native": 6, "easy": 6}
    monkeypatch.setattr(discover, "load_sources", lambda _cfg: {"defaults": {**discover.DEFAULTS, "articles_per_run": 6, "per_feed": 6}, "languages": {"de": {"feeds": [
        *({"name": f"Zeitung {n}", "url": f"https://native.example/{n}"} for n in range(5)), {"name": "Leicht", "url": "https://easy.example/f", "learner": True}]}}})
    read: list[str] = []

    def article(url: str) -> Document:
        read.append(url)
        return Document(url, None, "de", [Section(None, ["Die Kinder spielen im Park."])])

    fetchers = discover.Fetchers(
        feed=lambda url, **_kw: [feeds.FeedEntry(f"Text {n}", f"{url}/{n}", None) for n in range(made["easy" if "easy" in url else "native"])],
        article=article, pause=lambda s: None)
    discover.discover_language(db, cfg, "de", fetchers=fetchers, videos=False)
    assert sum("easy" in url for url in read) >= 3 and sum("native" in url for url in read) >= 2
