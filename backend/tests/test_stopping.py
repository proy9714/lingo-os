"""Stopping the app while background work is running (issue #12): what hasn't started is given up, and the job that
wanted it goes back in the queue instead of failing with a traceback."""

from __future__ import annotations

import concurrent.futures.thread
import logging
import threading
import time

import pytest
from sqlalchemy import text

from app.jobs import runner as jobs
from app.services.pacing import STOPPING, AppStopping, fan_out


@pytest.fixture(autouse=True)
def _app_running():
    STOPPING.clear()
    yield
    STOPPING.clear()


def test_when_the_app_stops_the_queued_fetches_are_skipped() -> None:
    calls: list[int] = []
    lock = threading.Lock()

    def fetch(n: int) -> int:
        with lock:
            calls.append(n)
        if n == 1:
            STOPPING.set()  # Ctrl+C while the first fetches are under way
        time.sleep(0.05)
        return n

    with pytest.raises(AppStopping):
        for _ in fan_out(range(30), fetch, workers=2):
            pass
    assert len(calls) < 5  # not all 30 one after another before the app could close


def test_no_new_fetches_once_the_app_is_stopping() -> None:
    STOPPING.set()
    with pytest.raises(AppStopping):
        list(fan_out([1, 2], lambda n: n, workers=1))


def test_python_exiting_counts_as_the_app_stopping(monkeypatch) -> None:
    """The traceback in the issue: a job reached its fetches while Python was exiting."""
    monkeypatch.setattr(concurrent.futures.thread, "_shutdown", True)
    with pytest.raises(AppStopping):
        list(fan_out(range(3), lambda n: n, workers=2))


def _running_job(engine, kind: str) -> int:
    with engine.begin() as conn:
        job_id = jobs.enqueue(conn, kind, {}, lane="net", dedupe=False)
        conn.execute(text("UPDATE jobs SET status = 'running' WHERE id = :id"), {"id": job_id})
    return job_id


def test_a_job_cut_short_by_the_app_stopping_goes_back_in_the_queue(client, monkeypatch, caplog) -> None:
    def cut_short(ctx: jobs.JobContext) -> dict:
        raise AppStopping()

    monkeypatch.setitem(jobs.HANDLERS, "verify_candidates", cut_short)
    engine = client.app.state.engine
    job_id = _running_job(engine, "verify_candidates")
    with caplog.at_level(logging.WARNING):
        jobs.Runner(engine, client.app.state.cfg, lane="net")._run(job_id, "verify_candidates", {})
    with engine.connect() as conn:
        job = jobs.get_job(conn, job_id)
    assert job["status"] == "queued" and job["error"] is None
    assert not caplog.records  # no traceback in the terminal


def test_an_error_while_stopping_is_not_a_failure_but_one_while_running_is(client, monkeypatch) -> None:
    def broken(ctx: jobs.JobContext) -> dict:
        raise RuntimeError("the network went away")

    monkeypatch.setitem(jobs.HANDLERS, "verify_candidates", broken)
    engine, cfg = client.app.state.engine, client.app.state.cfg

    stopping = jobs.Runner(engine, cfg, lane="net")
    stopping.stop()
    interrupted = _running_job(engine, "verify_candidates")
    stopping._run(interrupted, "verify_candidates", {})

    failed = _running_job(engine, "verify_candidates")
    jobs.Runner(engine, cfg, lane="net")._run(failed, "verify_candidates", {})

    with engine.connect() as conn:
        assert jobs.get_job(conn, interrupted)["status"] == "queued"
        assert jobs.get_job(conn, failed)["status"] == "failed"
        assert jobs.get_job(conn, failed)["error"] == "the network went away"
