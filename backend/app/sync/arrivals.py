"""What the computer does when another device's changes arrive (docs/SYNC.md), however they came: from a paired
phone, a shared folder or a sync file.

* A language added elsewhere: fetch its tools here.
* A text or article added on the phone (phase 5): the phone split it into words with what it has; the computer runs its
  own language tools on it (lemmas, readings) in the background, as for a text added here.
* An article the phone found by itself (docs/PEERS.md, phase C): its text stays on the phone, so the computer reads it
  from its site, and it joins the suggestions here too. (A video found there is measured with this computer's own finds.)
"""

from __future__ import annotations

from typing import Any, Iterable

from sqlalchemy import Engine, text

from app.config import AppConfig


def after_receive(cfg: AppConfig, engine: Engine, entries: Iterable[dict[str, Any]]) -> dict[str, Any]:
    entities = {str(e.get("entity")) for e in entries if isinstance(e, dict)}
    out: dict[str, Any] = {"analysing": 0}
    if "languages" in entities:
        from app.services.backup import _download_missing
        from app.services.languages import forget_added_languages

        forget_added_languages()
        _download_missing(cfg, engine)
    if "content_chunks" in entities:
        out["analysing"] = analyse_arrived_texts(engine)
    if "content_items" in entities:
        out["reading"] = read_arrived_articles(engine)
    return out


def analyse_arrived_texts(engine: Engine) -> int:
    """Queue the computer's analysis for texts that arrived with their paragraphs and haven't been analysed here."""
    from app.jobs.runner import enqueue

    with engine.begin() as conn:
        ids = conn.execute(
            text(
                "SELECT ci.id FROM content_items ci WHERE ci.origin = 'user_added' AND ci.type IN ('text', 'article') "
                "AND ci.analysis_status = 'pending' AND EXISTS (SELECT 1 FROM content_chunks c WHERE c.content_item_id = ci.id) "
                "AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.kind = 'analyze_content' AND j.status IN ('queued', 'running') "
                "AND json_extract(j.payload_json, '$.item_id') = ci.id)"
            )
        ).scalars().all()
        for item_id in ids:
            enqueue(conn, "analyze_content", {"item_id": item_id}, dedupe=False)
    return len(ids)


FOUND_ELSEWHERE = (
    "FROM content_items ci WHERE ci.origin = 'scraper' AND ci.type = 'article' AND ci.source = 'web' AND ci.status = 'candidate' "
    "AND ci.analysis_status = 'pending' AND ci.source_url LIKE 'http%' AND json_extract(ci.metadata_json, '$.found_on') = 'phone' "
    "AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.content_item_id = ci.id)"
)


def read_arrived_articles(engine: Engine) -> int:
    """Queue one job that reads the articles a phone found (app/jobs/analysis.py)."""
    from app.jobs.runner import enqueue

    with engine.begin() as conn:
        waiting = int(conn.execute(text(f"SELECT COUNT(*) {FOUND_ELSEWHERE}")).scalar() or 0)
        if waiting:
            enqueue(conn, "extract_text", {})
    return waiting
