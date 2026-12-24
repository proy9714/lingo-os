"""Variety in the suggestion lists: learner and native content, many channels and formats, nothing above your level
left out (services/variety.py, ranker.diversify)."""

from __future__ import annotations

import statistics

from sqlalchemy import text

from app.services import variety


def _item(conn, title: str, creator: str, *, kind: str = "youtube", score: float = 0.8, band: str = "i_plus_1",
          site: str | None = None) -> int:
    meta = '{"site": "%s"}' % site if site else "{}"
    item_id = conn.execute(
        text(
            "INSERT INTO content_items (language_code, type, title, creator, origin, source, external_id, analysis_status, "
            "status, metadata_json, duration_sec) VALUES ('de', :k, :t, :c, 'scraper', :src, :e, 'done', 'candidate', :m, 600)"
        ),
        {"k": kind, "t": title, "c": creator, "src": "youtube" if kind == "youtube" else "web", "e": f"x-{title}", "m": meta},
    ).lastrowid
    coverage = {"too_easy": 0.995, "comfortable": 0.97, "i_plus_1": 0.93, "stretch": 0.88, "too_hard": 0.75}[band]
    conn.execute(
        text("INSERT INTO content_scores (content_item_id, profile_version, coverage, expected_unknown, i1_score, band) "
             "VALUES (:i, 1, :c, 12, :s, :b)"),
        {"i": item_id, "c": coverage, "s": score, "b": band},
    )
    return item_id


def test_what_each_item_is_comes_from_its_title_and_channel() -> None:
    cases = {
        ("Deutsch lernen: Perfekt oder Präteritum? (B1)", "Deutsch mit Marija"): ("learner", "lesson"),
        ("Easy German 512: Wohnen in Berlin", "Easy German"): ("learner", None),
        ("Die Geschichte der Hanse | Doku", "ZDFinfo Dokumentationen"): ("native", "documentary"),
        ("Interview mit Olaf Scholz", "phoenix"): ("native", "interview"),
        ("tagesschau 20:00 Uhr", "tagesschau"): ("native", "news"),
        ("Mein Alltag in Tokio | Vlog", "Lisa Reist"): ("native", "vlog"),
        ("Aprende español con historias: nivel A2", "Dreaming Spanish"): ("learner", None),
        ("日本の歴史 ドキュメンタリー", "NHK"): ("native", "documentary"),
        ("Artikel über Start-ups", "Gründerszene"): ("native", None),  # "art" in "Artikel"/"Start" is not culture
        # a title in English on a German video is aimed at learners
        ("The 10 most common interview questions: With answers for you", "Simply Deutsch"): ("learner", "interview"),
        ("Mein Morgen in Berlin | Vlog", "Lisa"): ("native", "vlog"),
    }
    for (title, creator), (audience, fmt) in cases.items():
        got = variety.classify({"type": "youtube", "title": title, "creator": creator})
        assert got[0] == audience, (title, got)
        if fmt is not None:
            assert got[1] == fmt, (title, got)
    assert variety.classify({"type": "youtube", "title": "Ein Tag in Hamburg", "creator": "Kanal"}, frozenset({"kanal"}))[0] == "learner"
    assert variety.classify({"type": "podcast_episode", "title": "Folge 12", "creator": "Show"})[1] == "talk"
    assert variety.classify({"type": "article", "title": "Berlin", "site": "Wikipedia"})[1] == "encyclopedia"


def test_the_watch_feed_mixes_learner_and_native_content_from_many_channels(client) -> None:
    engine = client.app.state.engine
    with engine.begin() as conn:
        # what a ranking by score alone would show first: three learner channels, all a close fit
        for n in range(60):
            _item(conn, f"Deutsch lernen: das Wort {chr(97 + n // 26) + chr(97 + n % 26)}ung", ["Easy German", "Deutsch mit Anja", "Learn German Daily"][n % 3], score=0.95 - n * 0.001)
        native = ["Doku: Die Alpen", "Interview mit einer Bäckerin", "Nachrichten am Abend", "Mein Alltag in Köln | Vlog",
                  "Reise durch Sachsen", "Wissenschaft: Schwarze Löcher", "Rezept: Apfelstrudel", "Kabarett am Freitag"]
        for n in range(24):
            _item(conn, f"{native[n % len(native)]} {n}", f"Kanal {n % 12}", score=0.6 - n * 0.002)
        for n in range(10):
            _item(conn, f"Doku über Physik {n}", f"Wissen {n % 5}", score=0.08, band="too_hard")
        for n in range(4):
            _item(conn, f"Kinderlied {n}", "Kinderkanal", score=0.1, band="too_easy")
    first = client.get("/api/feed", params={"lang": "de", "shelf": "watch", "limit": 24}).json()
    page = first["items"]
    audiences = [i["audience"] for i in page]
    assert 0.3 <= audiences.count("native") / len(page) <= 0.7  # both kinds share the screen
    assert variety.owner_runs(page, 8) <= 2  # no channel takes more than 2 of any 8 neighbouring places
    assert len({i["format"] for i in page if i["format"]}) >= 4
    reach = [i for i in page if i["reach"]]
    assert reach and len(reach) <= 4 and any(i["reach"] == "challenge" for i in reach)  # above your level: shown, not hidden
    assert any("challenge" in r for i in reach for r in i["reasons"])
    # still relevant: the first screen has the best of each kind
    everything = list(page)
    offset = first["next_offset"]
    while offset is not None:
        more = client.get("/api/feed", params={"lang": "de", "shelf": "watch", "limit": 24, "offset": offset}).json()
        everything += more["items"]
        offset = more["next_offset"]
    assert first["total"] == len(everything) == 98  # nothing dropped, whatever its level
    assert len({i["id"] for i in everything}) == 98  # and nothing twice
    for audience in ("learner", "native"):  # within each kind, the best come first
        shown = [i["score"] for i in page if not i["reach"] and i["audience"] == audience]
        later = [i["score"] for i in everything[24:] if not i["reach"] and i["audience"] == audience]
        assert statistics.mean(shown) > statistics.mean(later)


def test_the_level_filter_still_finds_hard_content(client) -> None:
    engine = client.app.state.engine
    with engine.begin() as conn:
        for n in range(40):
            _item(conn, f"Lektion {n}", f"Lehrer {n % 4}", score=0.9)
        _item(conn, "Doku: Quantenphysik", "Wissen", score=0.05, band="too_hard")
    hard = client.get("/api/feed", params={"lang": "de", "shelf": "watch", "level": "hard"}).json()
    assert [i["title"] for i in hard["items"]] == ["Doku: Quantenphysik"]


def test_articles_from_one_site_do_not_fill_the_read_feed(client) -> None:
    engine = client.app.state.engine
    with engine.begin() as conn:
        for n in range(30):
            _item(conn, f"Nachricht {n}", "tagesschau", kind="article", site="tagesschau", score=0.95)
        for n, site in enumerate(["Spektrum", "Zeit Wissen", "GEO", "Wikipedia", "duda.news", "Der Standard"]):
            _item(conn, f"Artikel {n}", site, kind="article", site=site, score=0.5)
    items = client.get("/api/feed", params={"lang": "de", "shelf": "read", "limit": 12}).json()["items"]
    assert variety.owner_runs(items[:8], 8) <= 2  # while other sites are waiting, one site gets 2 of 8 places
    assert len({i["site"] for i in items[:8]}) == 7  # every site is on the first screen
    assert [i["site"] for i in items[8:]] == ["tagesschau"] * 4  # then the cap gives way: nothing is held back


def test_news_takes_at_most_a_third_of_the_read_feed_while_other_reading_waits(client) -> None:
    papers = ["DW Nachrichten", "tagesschau", "BBC Mundo", "Le Monde", "ANSA", "Digi24"]
    with client.app.state.engine.begin() as conn:
        for n in range(24):
            _item(conn, f"Bericht {chr(97 + n) * 3}", papers[n % 6], kind="article", site=papers[n % 6], score=0.95 - n / 1000)
        for n in range(12):
            _item(conn, f"Entdeckung {chr(97 + n) * 3}", f"Magazin {n % 5}", kind="article", site=f"Magazin {n % 5}", score=0.5, band="too_hard" if n % 3 == 0 else "i_plus_1")
    items = client.get("/api/feed", params={"lang": "de", "shelf": "read", "limit": 36}).json()["items"]
    news = [i["format"] == "news" for i in items]
    assert len(items) == 36 and sum(news) == 24  # nothing is dropped
    # (what's far above your level has places of its own and never stands in for something to read)
    last_other = max(n for n, i in enumerate(items) if i["format"] != "news" and not i["reach"])
    assert all(sum(news[start : start + variety.NEWS_WINDOW]) <= variety.NEWS_CAP for start in range(last_other - variety.NEWS_WINDOW + 2))
    assert variety.space_news([{"id": 1, "type": "article", "format": "news"}] * 20) == [{"id": 1, "type": "article", "format": "news"}] * 20


def test_newspapers_are_known_from_the_sources_list() -> None:
    def fmt(site: str, kind: str = "article") -> str | None:
        return variety.classify({"type": kind, "title": "Berlin im Winter", "site": site, "creator": site})[1]

    assert fmt("DW Nachrichten") == fmt("tagesschau") == fmt("Le Monde") == "news"
    assert fmt("GEO") is None and fmt("Le Monde", "youtube") is None  # a magazine; a paper's videos are of many kinds


def test_discovery_searches_for_native_content_as_well_as_lessons() -> None:
    import yaml

    from app.config import ROOT
    from app.services import discover

    sources = yaml.safe_load((ROOT / "config" / "sources.yaml").read_text(encoding="utf-8"))
    for lang, spec in sources["languages"].items():
        assert spec.get("native_searches") and spec.get("native_topics"), lang  # every language looks beyond lessons
        seen: set[str] = set()
        for run in range(4):
            queries = discover._queries(spec, "B1", run, count=3)
            assert len(queries) == 3 and len(set(queries)) == 3
            learner = [q for q in queries if q in discover._templated(spec["searches"], spec.get("topics") or [""], "B1", run, 3)]
            assert len(learner) == 1, (lang, queries)  # one search for lessons, two for content made for native speakers
            seen |= set(queries)
        assert len(seen) >= 8, lang  # each run asks for other topics
    # a language set up before native searches existed keeps its learner searches
    old = discover._queries({"searches": ["{topic} lernen"], "topics": ["Reisen", "Essen"]}, "A2", 0, 2)
    assert old == ["Reisen lernen", "Essen lernen"]


def test_a_varied_list_has_every_item_exactly_once() -> None:
    """Whatever the mix of channels, kinds and scores, building the list for variety reorders it and nothing else: no
    item is dropped and none comes twice (regression: an item reserved for its audience was placed a second time)."""
    import random

    from app.services import ranker

    for seed in range(12):
        rng = random.Random(seed)
        items = []
        for n in range(rng.randint(30, 160)):
            audience = "native" if rng.random() < 0.25 else "learner"
            owner = f"{audience}-{rng.randint(0, 3 if audience == 'native' else 8)}"
            items.append({"id": n, "type": "youtube", "title": f"Video {n}", "creator": owner, "audience": audience,
                          "format": rng.choice([None, "news", "vlog", "lesson"]), "score": rng.random(),
                          "estimated": rng.random() < 0.3, "band": "i_plus_1"})
        items.sort(key=lambda i: -i["score"])
        placed = ranker.diversify(items, lambda i: i["score"], {}, None, explore=False, balance=True, whole=True)
        assert sorted(i["id"] for i in placed) == list(range(len(items))), seed


def test_new_things_come_regularly_but_only_when_they_are_worth_it() -> None:
    old = [{"id": n, "type": "youtube", "creator": f"K{n}", "score": 2.0 - n / 100} for n in range(20)]
    new = [{"id": 100 + n, "type": "youtube", "creator": f"N{n}", "score": 1.0, "_new": True} for n in range(2)]
    poor = {"id": 200, "type": "youtube", "creator": "P", "score": 0.1, "_new": True}
    out = [i["id"] for i in variety.keep_fresh([*old, *new, poor], lambda i: i["score"])]
    assert (out.index(100), out.index(101)) == (2, 8) and out[-1] == 200
    assert sorted(out) == sorted(i["id"] for i in (*old, *new, poor))


def test_news_at_your_level_does_not_give_way_to_something_far_above_it() -> None:
    news = [{"id": n, "type": "article", "format": "news", "site": f"Z{n}", "score": 1.0} for n in range(8)]
    poem = {"id": 50, "type": "article", "format": "story", "site": "P", "score": 0.1}
    good = {"id": 51, "type": "article", "format": "story", "site": "G", "score": 0.6}
    out = [i["id"] for i in variety.space_news([*news, poem, good], lambda i: i["score"])]
    assert out.index(51) == variety.NEWS_CAP and out.index(50) >= 9
