"""Which paired phone is syncing with this computer right now, and how far along it is (kept in memory only).

The phone works out its own progress and sends it with each sync request, then says when it's done. The computer
shows it (Settings → Phone and the top bar), so you know when the two can be parted.
"""

from __future__ import annotations

import threading
import time
from typing import Any

STALE_SECONDS = 45.0  # a phone that said nothing for this long went out of reach mid-sync
RECENT_SECONDS = 20.0  # a finished sync is shown this long

_lock = threading.Lock()
_syncs: dict[str, dict[str, Any]] = {}


def report(device: str, progress: Any) -> None:
    """The phone's progress, sent with a sync request: {"fraction": 0..1, "phase": str, "seconds_left": n | None}."""
    if not isinstance(progress, dict):
        return
    try:
        fraction = max(0.0, min(1.0, float(progress.get("fraction") or 0)))
    except (TypeError, ValueError):
        fraction = 0.0
    left = progress.get("seconds_left")
    now = time.monotonic()
    with _lock:
        entry = _syncs.get(device)
        if not entry or entry.get("finished") is not None:
            entry = _syncs[device] = {"started": now, "finished": None, "ok": None}
        entry.update(
            fraction=fraction,
            phase=str(progress.get("phase") or "")[:40],
            seconds_left=float(left) if isinstance(left, (int, float)) else None,
            updated=now,
        )


def finish(device: str, ok: bool) -> None:
    now = time.monotonic()
    with _lock:
        entry = _syncs.setdefault(device, {"started": now, "phase": "", "seconds_left": None})
        entry.update(finished=now, updated=now, ok=bool(ok), fraction=1.0 if ok else entry.get("fraction", 0.0), seconds_left=0)


def current() -> list[dict[str, Any]]:
    """Syncs going on now, and those that ended in the last moments (finished, or cut off)."""
    now = time.monotonic()
    out: list[dict[str, Any]] = []
    with _lock:
        for device, e in list(_syncs.items()):
            if e.get("finished") is None and now - e["updated"] > STALE_SECONDS:
                e.update(finished=e["updated"], ok=False)  # went quiet: out of reach mid-sync
            ended = e.get("finished")
            if ended is not None and now - ended > RECENT_SECONDS:
                _syncs.pop(device, None)
                continue
            out.append({
                "device": device,
                "state": "syncing" if ended is None else ("done" if e.get("ok") else "interrupted"),
                "fraction": round(float(e.get("fraction") or 0), 3),
                "phase": e.get("phase") or "",
                "seconds_left": None if e.get("seconds_left") is None else round(e["seconds_left"]),
                "seconds": round((ended if ended is not None else now) - e["started"], 1),
            })
    return out


def clear() -> None:
    with _lock:
        _syncs.clear()
