"""Searching inside books and texts, and what an .epub gives (services/text_search.py, ingest/documents.py)."""

from __future__ import annotations

import io
import zipfile

import pytest
from sqlalchemy import text

from app.db.engine import make_engine
from app.ingest import documents
from tests.test_manga import make_mokuro_volume, png

CHAPTERS = ["Der Fuchs lief durch den Wald.", "Am Abend schlief der Fuchs im Gras.", "Der Bär kam später."]


def epub(chapters: list[str], extra: dict[str, bytes] | None = None, hrefs: list[str] | None = None) -> bytes:
    hrefs = hrefs or [f"c{i}.xhtml" for i in range(len(chapters))]
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("META-INF/container.xml", '<container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>'
                                             '<rootfile full-path="OEBPS/b.opf"/></rootfiles></container>')
        items = "".join(f'<item id="c{i}" href="{h}"/>' for i, h in enumerate(hrefs))
        spine = "".join(f'<itemref idref="c{i}"/>' for i in range(len(chapters)))
        z.writestr("OEBPS/b.opf", '<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata>'
                                  '<dc:title>Waldtiere</dc:title><dc:creator>A. Autor</dc:creator></metadata><manifest>'
                                  f'<item id="img" href="cover.png" properties="cover-image"/>{items}</manifest><spine>{spine}</spine></package>')
        z.writestr("OEBPS/cover.png", png(4, 6))
        for h, chapter in zip(hrefs, chapters):
            z.writestr(f"OEBPS/{h.replace('%20', ' ')}", f"<html><body><h1>{chapter[:3]}</h1><p>{chapter}</p></body></html>")
        for name, data in (extra or {}).items():
            z.writestr(name, data)
    return out.getvalue()


def upload(client, data: bytes, name: str = "Waldtiere.epub", lang: str = "de") -> dict:
    response = client.post("/api/content/upload", data={"lang": lang}, files={"file": (name, data)})
    assert response.status_code == 201, response.text
    return response.json()


def test_places_in_every_text_and_in_one_book_open_at_their_page(client) -> None:
    book = upload(client, epub(CHAPTERS))
    client.post("/api/content/text", json={"lang": "de", "title": "Notiz", "text": "Ein FUCHS im Garten."})
    found = client.get("/api/content/search", params={"lang": "de", "q": " fuchs "}).json()
    assert (found["q"], found["total"], len(found["items"])) == ("fuchs", 3, 2)
    inside = client.get(f"/api/content/{book['id']}/search", params={"q": "Fuchs"}).json()
    hits = inside["items"][0]["hits"]
    assert [h["page"] for h in hits] == [1, 2] and hits[1]["before"] == "Am Abend schlief der "
    page = client.get(f"/api/content/{book['id']}/page/2").json()
    assert hits[1]["seq"] in [p["seq"] for p in page["paragraphs"]]
    first = client.get(f"/api/content/{book['id']}/search", params={"q": "Fuchs", "limit": 1}).json()
    assert first["next_offset"] == 1 and first["total"] == 2
    assert client.get("/api/content/search", params={"lang": "de", "q": "  "}).status_code == 422
    assert client.get("/api/content/999/search", params={"q": "x"}).status_code == 404


def test_short_and_awkward_searches(client) -> None:
    client.post("/api/content/text", json={"lang": "de", "title": "T", "text": 'Es sind 50% "Rabatt" im Ärmel.'})

    def total(q: str) -> int:
        return client.get("/api/content/search", params={"lang": "de", "q": q}).json()["total"]

    assert [total(q) for q in ("0%", "_%", "är", '"Rabatt"', "NOT", "Rabatt OR x")] == [1, 0, 1, 1, 0, 0]


def test_japanese_and_manga_are_searched_too(client, cfg) -> None:
    client.post("/api/content/text", json={"lang": "ja", "title": "話", "text": "週末は公園を散歩します。"})
    make_mokuro_volume(cfg.data_dir / "inbox" / "manga")
    client.post("/api/manga/scan")
    assert client.get("/api/content/search", params={"lang": "ja", "q": "週末"}).json()["total"] == 1
    volume = client.get("/api/content", params={"lang": "ja", "shelf": "manga"}).json()["items"][0]
    word = client.get(f"/api/manga/{volume['id']}/page/1").json()["blocks"][0]["text"][:3]
    hit = client.get(f"/api/content/{volume['id']}/search", params={"q": word}).json()["items"][0]["hits"][0]
    assert hit["page"] == 1 and hit["match"] == word


def test_an_epub_gives_its_cover_and_a_protected_one_says_so(client, tmp_path) -> None:
    book = upload(client, epub(CHAPTERS[:2], hrefs=["one%20two.xhtml", "b.xhtml"]))
    assert book["page_count"] == 2
    picture = client.get(f"/api/content/{book['id']}/cover")
    assert picture.headers["content-type"] == "image/png" and picture.content == png(4, 6)
    enc = ('<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:e="http://www.w3.org/2001/04/xmlenc#">'
           '<e:EncryptedData><e:EncryptionMethod Algorithm="{}"/></e:EncryptedData></encryption>')
    fonts = tmp_path / "fonts.epub"
    fonts.write_bytes(epub(CHAPTERS, {"META-INF/encryption.xml": enc.format("http://www.idpf.org/2008/embedding").encode()}))
    assert len(documents.parse_epub(fonts).sections) == 3
    locked = tmp_path / "locked.epub"
    locked.write_bytes(epub(CHAPTERS, {"META-INF/encryption.xml": enc.format("http://www.w3.org/2001/04/xmlenc#aes128-cbc").encode()}))
    with pytest.raises(documents.DocumentError, match="copy-protected"):
        documents.parse_epub(locked)


def test_a_book_deleted_on_a_phone_comes_back_when_added_again(client, cfg) -> None:
    file = epub(CHAPTERS)  # built once: a zip holds the time it was made, so a second one would be another book
    book = upload(client, file)
    engine = make_engine(cfg.db_path)
    with engine.begin() as conn:
        conn.execute(text("UPDATE content_items SET status = 'archived', progress = 0.4 WHERE id = :i"), {"i": book["id"]})
    engine.dispose()
    again = upload(client, file)
    assert (again["id"], again["status"]) == (book["id"], "in_progress")


def test_a_flat_cbz_is_named_after_its_file(client) -> None:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as z:
        z.writestr("1.png", png(4, 6))
    result = client.post("/api/manga/upload", data={"lang": "ja"}, files={"file": ("Yotsuba 3.cbz", out.getvalue())}).json()
    item = client.get(f"/api/content/{result['results'][0]['item_id']}").json()
    assert (item["title"], item["external_id"]) == ("Yotsuba 3", "Yotsuba 3/Yotsuba 3")
