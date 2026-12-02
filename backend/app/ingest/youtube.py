"""YouTube metadata and captions through yt-dlp (no API key, nothing downloaded but text).

yt-dlp needs a JavaScript runtime for YouTube; Node (already required by the frontend) is used.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from app.ingest.subtitles import Cue, parse_json3, parse_vtt

VIDEO_ID = re.compile(r"(?:v=|youtu\.be/|shorts/|embed/|live/|^)([A-Za-z0-9_-]{11})(?:[?&#/]|$)")
PREFERRED_EXTS = ("json3", "vtt", "srt")


class YouTubeError(RuntimeError):
    pass


@dataclass
class VideoInfo:
    video_id: str
    title: str
    channel: str | None
    duration: int | None
    language: str | None
    thumbnail: str | None
    raw: dict[str, Any]


@dataclass
class Captions:
    kind: str  # 'manual' | 'auto_caption'
    track_lang: str
    fmt: str
    cues: list[Cue]


def parse_video_id(value: str) -> str | None:
    match = VIDEO_ID.search(value.strip())
    return match.group(1) if match else None


def network_options() -> dict[str, Any]:
    """YouTube often refuses requests from cloud servers. On a server you can pass it a browser's cookies
    (LINGO_YTDLP_COOKIES: the path of a cookies.txt exported from a browser signed in to YouTube) and/or send its
    requests through another connection (LINGO_YTDLP_PROXY, e.g. socks5://100.101.102.103:1080 on your home network)."""
    out: dict[str, Any] = {}
    cookies = os.environ.get("LINGO_YTDLP_COOKIES")
    if cookies and Path(cookies).is_file():
        out["cookiefile"] = cookies
    proxy = os.environ.get("LINGO_YTDLP_PROXY")
    if proxy:
        out["proxy"] = proxy
    return out


class Warnings:
    """yt-dlp's logger: prints nothing, but keeps the warnings, which say why a video came back without formats."""

    def __init__(self) -> None:
        self.messages: list[str] = []

    def debug(self, msg: str) -> None: ...
    def info(self, msg: str) -> None: ...

    def warning(self, msg: str) -> None:
        self.messages.append(msg)

    def error(self, msg: str) -> None:
        self.messages.append(msg)


def _ydl(**extra: Any):  # imported lazily: yt-dlp is slow to import
    from yt_dlp import YoutubeDL

    return YoutubeDL(
        {
            "skip_download": True,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "js_runtimes": {"node": {}},
            "socket_timeout": 20,
            "logger": Warnings(),
            **network_options(),
            **extra,
        }
    )


@dataclass
class Listing:
    """One entry of a search or channel listing (flat: no per-video request)."""

    video_id: str
    title: str
    channel: str | None
    duration: int | None
    channel_url: str | None = None


def _channel_url(entry: dict[str, Any], info: dict[str, Any]) -> str | None:
    url = entry.get("channel_url") or entry.get("uploader_url")
    if url:
        return url
    channel_id = entry.get("channel_id") or info.get("channel_id")
    if channel_id:
        return f"https://www.youtube.com/channel/{channel_id}"
    return info.get("channel_url") or info.get("uploader_url")


def _flat(url: str, limit: int, start: int = 1, lang: str | None = None) -> list[Listing]:
    # YouTube translates titles into the interface language (English by default): ask in the learner's language
    extra: dict[str, Any] = {"extractor_args": {"youtube": {"lang": [lang]}}} if lang else {}
    try:
        with _ydl(extract_flat="in_playlist", playliststart=start, playlistend=start + limit - 1, noplaylist=False, **extra) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as exc:
        raise YouTubeError(short_error(exc)) from exc
    out = []
    for entry in (info or {}).get("entries") or []:
        video_id = entry.get("id")
        if not video_id or len(video_id) != 11:
            continue
        out.append(
            Listing(
                video_id=video_id,
                title=entry.get("title") or video_id,
                channel=entry.get("channel") or entry.get("uploader") or info.get("channel") or info.get("uploader"),
                duration=int(entry["duration"]) if entry.get("duration") else None,
                channel_url=_channel_url(entry, info or {}),
            )
        )
    return out[:limit]


def search(query: str, limit: int = 10, lang: str | None = None, start: int = 1) -> list[Listing]:
    """YouTube search results for `query` (yt-dlp's ytsearch, no API key), with titles as shown in `lang`: results
    start … start + limit - 1. YouTube hands out results a page (about 20) at a time, each page asked for after the
    one before it, so a later page costs the requests for the ones before it too."""
    return _flat(f"ytsearch{start + limit - 1}:{query}", limit, start, lang=lang)


def channel_uploads(channel_url: str, limit: int = 10, start: int = 1, lang: str | None = None) -> list[Listing]:
    """A channel's uploads from its /videos tab, newest first: entries start … start + limit - 1."""
    url = channel_url.rstrip("/")
    for suffix in ("/featured", "/videos", "/streams", "/shorts"):
        if url.endswith(suffix):
            url = url[: -len(suffix)]
    return _flat(url + "/videos", limit, start, lang=lang)


def fetch_info(video_id: str) -> VideoInfo:
    """Title, channel and caption tracks. The audio and video formats aren't needed for any of that, so a video
    whose formats yt-dlp can't read (YouTube changed its player again) still gets its captions (issue #9)."""
    log = Warnings()
    try:
        with _ydl(ignore_no_formats_error=True, logger=log) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    except Exception as exc:  # yt-dlp raises many error types
        raise YouTubeError(short_error(exc, log.messages)) from exc
    info = info or {}
    if not info.get("formats") and not info.get("subtitles") and not info.get("automatic_captions"):
        # nothing at all: a private, removed or blocked video, or yt-dlp out of date. The warnings say which.
        reason = next((m for m in log.messages if not _SOLVER.search(m) and not _GENERIC.search(m)), "")
        raise YouTubeError(short_error(RuntimeError(reason or "This video is not available"), log.messages))
    return VideoInfo(
        video_id=video_id,
        title=info.get("title") or video_id,
        channel=info.get("channel") or info.get("uploader"),
        duration=info.get("duration"),
        language=info.get("language"),
        thumbnail=info.get("thumbnail"),
        raw=info,
    )


def _pick(tracks: dict[str, list[dict[str, Any]]], keys: list[str]) -> tuple[str, dict[str, Any]] | None:
    for key in keys:
        for track_lang, formats in tracks.items():
            if track_lang != key:
                continue
            for ext in PREFERRED_EXTS:
                fmt = next((f for f in formats if f.get("ext") == ext and f.get("url")), None)
                if fmt:
                    return track_lang, fmt
    return None


def choose_track(info: dict[str, Any], lang: str, strict: bool = False) -> tuple[str, str, dict[str, Any]] | None:
    """Uploaded subtitles first, then YouTube's own-language automatic captions.

    `strict` (used for discovery) refuses YouTube's machine-translated tracks: an automatic track only counts when it
    is the video's original language, so an English video with auto-translated German captions is not "German".
    """
    spoken = (info.get("language") or "").split("-")[0]
    if strict and spoken and spoken != lang:
        return None  # e.g. an English lesson with Spanish subtitles: the subtitles are a translation
    manual = info.get("subtitles") or {}
    manual_keys = [lang] + sorted(k for k in manual if k.startswith(f"{lang}-"))
    picked = _pick(manual, manual_keys)
    if picked:
        return "manual", picked[0], picked[1]
    auto = info.get("automatic_captions") or {}
    keys = [f"{lang}-orig"] + ([lang] if not strict or spoken == lang else [])
    picked = _pick(auto, keys)
    if picked:
        return "auto_caption", picked[0], picked[1]
    return None


def fetch_captions(video_id: str, lang: str, info: VideoInfo | None = None, strict: bool = False) -> Captions | None:
    info = info or fetch_info(video_id)
    choice = choose_track(info.raw, lang, strict)
    if choice is None:
        return None
    kind, track_lang, fmt = choice
    try:
        with _ydl() as ydl:
            raw = ydl.urlopen(fmt["url"]).read().decode("utf-8", errors="replace")
    except Exception as exc:
        raise YouTubeError(short_error(exc)) from exc
    cues = parse_json3(raw) if fmt["ext"] == "json3" else parse_vtt(raw)
    return Captions(kind=kind, track_lang=track_lang, fmt=fmt["ext"], cues=cues) if cues else None


def fetch_translation(video_id: str, to: str = "en") -> list[Cue]:
    """Captions in another language (English by default) to show under the transcript: uploaded ones first, then
    YouTube's automatic translation. Empty if there are none."""
    info = fetch_info(video_id).raw
    manual = info.get("subtitles") or {}
    picked = _pick(manual, [to] + sorted(k for k in manual if k.startswith(f"{to}-")))
    if not picked:
        picked = _pick(info.get("automatic_captions") or {}, [to, f"{to}-orig"])
    if not picked:
        return []
    _lang, fmt = picked
    try:
        with _ydl() as ydl:
            raw = ydl.urlopen(fmt["url"]).read().decode("utf-8", errors="replace")
    except Exception as exc:
        raise YouTubeError(short_error(exc)) from exc
    return parse_json3(raw) if fmt["ext"] == "json3" else parse_vtt(raw)


ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
UNAVAILABLE = re.compile(r"video (?:is )?(?:not available|unavailable)", re.IGNORECASE)
# yt-dlp couldn't solve the JavaScript challenge in YouTube's player. Every format is then dropped, and yt-dlp blames
# the video ("This video is not available") although it plays fine in a browser. A newer yt-dlp is the fix.
_SOLVER = re.compile(r"challenge solving failed|Error solving \w+ challenge|missing a URL", re.IGNORECASE)
_GENERIC = re.compile(r"No video formats found|Requested format is not available", re.IGNORECASE)  # follow the reason
OUTDATED = ("the video is fine, but YouTube changed its player and the app's YouTube downloader (yt-dlp) can't read "
            "it yet. Updating Lingo OS fixes this: git pull, then npm run setup")


def short_error(exc: BaseException, warnings: list[str] | None = None) -> str:
    """yt-dlp's error as one plain line: no terminal colours, no "ERROR: [youtube] <id>:" prefix, no traceback.

    `warnings` are the ones yt-dlp logged on the way (Warnings): they tell a video YouTube really won't serve apart
    from one yt-dlp couldn't read.
    """
    lines = ANSI.sub("", str(exc)).strip().splitlines()
    message = lines[0].strip() if lines else ""
    message = re.sub(r"^ERROR:\s*", "", message)
    message = re.sub(r"^\[[^\]]+\]\s*(?:[A-Za-z0-9_-]{11}:\s*)?", "", message)
    if UNAVAILABLE.search(message):
        if any(_SOLVER.search(w) for w in warnings or []):
            return OUTDATED
        return "this video isn't available (it may be private, removed, or blocked in your country)"
    return message[:300] or exc.__class__.__name__
