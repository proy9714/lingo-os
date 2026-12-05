"""What the computer does when another device's changes arrive (docs/SYNC.md), however they came: through the sync
server, a shared folder or a sync file.

* A language added elsewhere: fetch its tools here.
* A text or article added on the phone (phase 5): the phone split it into words with what it has; the computer runs its
  own language tools on it (lemmas, readings) in the background, as for a text added here.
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
