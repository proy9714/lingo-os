"""Analyse a large item (a whole book) off the request path; read the articles a phone found."""

from __future__ import annotations

from typing import Any

from sqlalchemy import text

from app.jobs.runner import JobContext, register
from app.services.content import analyze_item, prepare_analysis


@register("analyze_content")
def analyze_content(ctx: JobContext) -> dict[str, Any]:
    item_id = int(ctx.payload["item_id"])
    ctx.progress(0.1, "analysing text")
    with ctx.engine.begin() as conn:
        result = analyze_item(conn, item_id)
    return {"item_id": item_id, "analysed": result is not None}


@register("extract_text")
def read_found_articles(ctx: JobContext) -> dict[str, Any]:
    """Articles a phone found by itself arrive without their text (app/sync/arrivals.py): read each from its site and
    measure it here, so it is suggested on this computer as well. One that can't be read is left out from then on."""
    from app.ingest import documents
    from app.services import recommend
    from app.services.pacing import writing
    from app.sync.arrivals import FOUND_ELSEWHERE

    with ctx.engine.connect() as conn:
        rows = conn.execute(text(f"SELECT ci.id, ci.language_code, ci.source_url, ci.title {FOUND_ELSEWHERE} ORDER BY ci.id DESC LIMIT 60")).all()
    read = failed = 0
    for number, (item_id, lang, url, title) in enumerate(rows):
        if ctx.cancelled():
            break
        ctx.progress(number / len(rows), f"reading {title[:60]}")
        try:
            doc = documents.fetch_article(url)
        except documents.DocumentError:
            with writing(ctx.engine) as conn:
                conn.execute(text("UPDATE content_items SET analysis_status = 'no_text' WHERE id = :i"), {"i": item_id})
            failed += 1
            continue
        paragraphs = [(f"s{s}:p{p}", value) for s, section in enumerate(doc.sections) for p, value in enumerate(section.paragraphs)]
        prepare_analysis(lang, [value for _, value in paragraphs])
        with writing(ctx.engine) as conn:
            conn.execute(
                text("INSERT INTO content_chunks (content_item_id, seq, locator, text) VALUES (:id, :seq, :loc, :text)"),
                [{"id": item_id, "seq": n, "loc": loc, "text": value} for n, (loc, value) in enumerate(paragraphs)],
            )
            analyze_item(conn, item_id)
        read += 1
    if read:
        recommend.mark_stale()
    return {"read": read, "failed": failed}
