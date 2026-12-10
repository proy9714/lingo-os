"""The Level Lab: one test, on the computer only, with a working AI (app/level/vocab_test.py, docs/LEVEL_LAB.md)."""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import Connection, text

from app.ai.gateway import AIUnavailable, Gateway
from app.api.ai import get_ai
from app.api.deps import get_cfg, get_conn, get_dict_conn, require_language
from app.config import AppConfig
from app.engine.profile import get_profile, starting_estimate
from app.level import ai_check, vocab_test

router = APIRouter(prefix="/api/level", tags=["level"])


class VocabAnswer(BaseModel):
    item_id: int
    choice: int | None = Field(default=None, ge=0, le=3)  # multiple choice; None = "I don't know"
    text: str | None = Field(default=None, max_length=600)  # a typed meaning or a translation; None or "" = "I don't know"
    ms: int | None = Field(default=None, ge=0, le=600_000)  # how long the answer took


def _test_error(exc: vocab_test.TestError) -> HTTPException:
    return HTTPException(status_code=409 if isinstance(exc, vocab_test.Locked) else 422, detail=str(exc))


@router.get("/check")
def check_overview(conn: Connection = Depends(get_conn), ai: Gateway = Depends(get_ai)) -> dict[str, Any]:
    """For Settings: which AI would mark the Level Lab, and whether it passed the marking check in each language."""
    return {"marker": ai_check.marker(ai), "pass_at": ai_check.PASS_AT,
            "languages": [{"language": lang, **ai_check.state(ai, conn, lang)} for lang in ai_check.languages(conn)]}


@router.post("/{lang}/check")
def check_run(lang: str, conn: Connection = Depends(get_conn), dict_conn: Connection = Depends(get_dict_conn),
              ai: Gateway = Depends(get_ai)) -> dict[str, Any]:
    """Check the chosen AI for the Level Lab in this language (about a minute: 16 marks and one test sentence)."""
    require_language(conn, lang)
    try:
        return ai_check.run(ai, conn, dict_conn, lang)
    except AIUnavailable as exc:
        raise HTTPException(status_code=503, detail=f"No AI could be reached: {exc}") from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.get("/{lang}/overview")
def overview(lang: str, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg),
             ai: Gateway = Depends(get_ai)) -> dict[str, Any]:
    require_language(conn, lang)
    vocab_test.warm_in_background(lang)
    skills = {
        r[0]: {"band": r[1], "band_low": r[2], "band_high": r[3], "last_tested_at": r[4]}
        for r in conn.execute(
            text(
                "SELECT skill, band, band_low, band_high, last_tested_at FROM skill_estimates "
                "WHERE language_code = :l AND skill = 'vocabulary'"
            ),
            {"l": lang},
        ).all()
    }
    history = []
    for r in conn.execute(
        text(
            "SELECT id, skill, method, status, result_json, started_at, finished_at FROM assessments "
            "WHERE language_code = :l AND skill = 'vocabulary' AND status = 'done' ORDER BY finished_at DESC LIMIT 10"
        ),
        {"l": lang},
    ).all():
        history.append(
            {"id": r[0], "skill": r[1], "method": r[2], "result": json.loads(r[4] or "{}"), "finished_at": r[6]}
        )
    for entry in history:  # newest result per skill
        skills.setdefault(entry["skill"], {}).setdefault("result", entry["result"])
    return {
        "language": lang,
        "profile": get_profile(conn, lang),
        "hours_estimate": starting_estimate(conn, cfg, lang),
        "skills": skills,
        "history": history,
        "test": ai_check.state(ai, conn, lang),  # whether the test can start here, and why not
    }


@router.post("/{lang}/vocab/start")
def vocab_start(lang: str, conn: Connection = Depends(get_conn), dict_conn: Connection = Depends(get_dict_conn),
                cfg: AppConfig = Depends(get_cfg), ai: Gateway = Depends(get_ai)) -> dict[str, Any]:
    require_language(conn, lang)
    try:
        return vocab_test.start(conn, dict_conn, cfg, ai, lang)
    except vocab_test.TestError as exc:
        raise _test_error(exc) from exc
    except vocab_test.MarkingFailed as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/vocab/{assessment_id}/answer")
def vocab_answer(
    assessment_id: int,
    body: VocabAnswer,
    conn: Connection = Depends(get_conn),
    dict_conn: Connection = Depends(get_dict_conn),
    cfg: AppConfig = Depends(get_cfg),
    ai: Gateway = Depends(get_ai),
) -> dict[str, Any]:
    try:
        return vocab_test.answer(conn, dict_conn, cfg, ai, assessment_id, body.item_id, choice=body.choice, typed=body.text,
                                 ms=body.ms)
    except vocab_test.TestError as exc:
        raise _test_error(exc) from exc
    except vocab_test.MarkingFailed as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc


@router.post("/vocab/{assessment_id}/finish")
def vocab_finish(assessment_id: int, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    try:
        return vocab_test.finish(conn, cfg, assessment_id)
    except vocab_test.TestError as exc:
        raise _test_error(exc) from exc
