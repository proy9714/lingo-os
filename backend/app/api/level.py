"""The Level Lab: one test, the adaptive vocabulary test (app/level/vocab_test.py, docs/LEVEL_LAB.md)."""

from __future__ import annotations

import json
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from sqlalchemy import Connection, text

from app.api.deps import get_cfg, get_conn, get_dict_conn, require_language
from app.config import AppConfig
from app.engine.profile import get_profile, starting_estimate
from app.level import vocab_test

router = APIRouter(prefix="/api/level", tags=["level"])


class VocabAnswer(BaseModel):
    item_id: int
    choice: int | None = Field(default=None, ge=0, le=3)  # None = "I don't know"
    ms: int | None = Field(default=None, ge=0, le=600_000)  # how long the answer took


@router.get("/{lang}/overview")
def overview(lang: str, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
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
    }


@router.post("/{lang}/vocab/start")
def vocab_start(lang: str, conn: Connection = Depends(get_conn), dict_conn: Connection = Depends(get_dict_conn)) -> dict[str, Any]:
    require_language(conn, lang)
    try:
        return vocab_test.start(conn, dict_conn, lang)
    except vocab_test.TestError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/vocab/{assessment_id}/answer")
def vocab_answer(
    assessment_id: int,
    body: VocabAnswer,
    conn: Connection = Depends(get_conn),
    dict_conn: Connection = Depends(get_dict_conn),
    cfg: AppConfig = Depends(get_cfg),
) -> dict[str, Any]:
    try:
        return vocab_test.answer(conn, dict_conn, cfg, assessment_id, body.item_id, body.choice, body.ms)
    except vocab_test.TestError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.post("/vocab/{assessment_id}/finish")
def vocab_finish(assessment_id: int, conn: Connection = Depends(get_conn), cfg: AppConfig = Depends(get_cfg)) -> dict[str, Any]:
    try:
        return vocab_test.finish(conn, cfg, assessment_id)
    except vocab_test.TestError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
