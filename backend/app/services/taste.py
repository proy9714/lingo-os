"""What you like to watch, listen to and read, learned from what you do (no ratings needed, like a video site's feed).

Signals, per item, weighted by how recent they are (half-life 120 days):
  + liked it (the thumbs up beside a video, episode or text): the strongest yes
  + finished it, watched most of it, came back to it, read a good part of it
  − disliked it (thumbs down), opened it and left almost at once; mildly, × without a reason
  − (weakly) a card you were shown again and again and never opened
From these the model learns:
  channels and sites   how much you engage with each one (shrunk toward neutral until there's enough evidence)
  length               which lengths you tend to finish
  format               which formats you finish: documentaries, interviews, news, vlogs, lessons … (services/variety.py)
  subject              what those were about: food, travel, history … (services/subjects.py)
  topics               three views of the words of what you enjoyed (topic words, not grammar words):
                         long-term   everything you enjoyed, half-life 120 days
                         lately      what you enjoyed in the last weeks (half-life 7 days): today's interests
                         nearest     each thing you enjoyed recently on its own, so two different interests
                                     (football and cooking) don't blur into one: a candidate close to any one of them
                                     counts ("because you watched …"), and one close to something you dismissed or
                                     left at once counts against; one nearly the same as something you watched,
                                     on another channel, is most likely a re-upload of it and isn't suggested
What you said you want more or less of (services/preferences.py) moves channel, format and subject on top of what was
learned. Each suggestion's rank is multiplied by exp(0.55·channel + 0.3·length + 0.35·format + 0.4·subject + 0.6·topic),
flattening out toward ×0.39 and ×2.6 so that favourites still differ from each other. Formats, subjects and lengths you
like in one language count faintly (0.3) in the others.

Leaving something early says nothing when it was above your level, nor does × with "too hard" or "too easy": that's
about the level, which has its own model (services/calibration.py).

What kind of content you consume is learned too, and shapes the lists rather than single scores:
  kinds          the share of your recent time (half-life 45 days) spent on videos, podcasts, reading and manga:
                 Today's short list gives each kind places in proportion, every kind keeping at least one
  native share   how much you take to content made for native speakers compared with content made for learners
                 (how often you open and finish each, not how much of each you were shown): the share of native
                 content the lists aim for, kept between 30% and 80% so neither ever disappears
  exploring      how often the first thing you try from a channel or show that's new to you works out: the more often,
                 the more places in a list explore (every 4th … every 8th)

Channels and sites are explored by Thompson sampling: each has a Beta belief of how likely you are to enjoy its next
video (from what you did with its others, recent ones counting most, and cards of it you kept scrolling past). Each
day the ranking draws once from every belief (daily_draw: the same on the computer and the phone): a channel you love draws high every time, one you've given up on draws
low, and one you've never tried draws anywhere, so promising unknowns get their chance without a fixed bonus.
"""

from __future__ import annotations

import math
import time
from collections import defaultdict
from dataclasses import dataclass, field
from threading import Lock
from typing import Any

from sqlalchemy import Connection, text

from app.services.catalog import name_key
from app.timeutil import from_iso, utc_now

HALF_LIFE_DAYS = 120.0
CHANNEL_SHRINK, LENGTH_SHRINK, FORMAT_SHRINK = 1.5, 3.0, 2.0
WEIGHTS = {"channel": 0.55, "length": 0.3, "format": 0.35, "subject": 0.4, "topic": 0.6}
PRIOR = 1.5  # Beta(1.5, 1.5): an untried channel could be anything, but not wildly so
CEILING = 0.95  # taste multiplies a score by e^±0.95 at most (×0.39 … ×2.6), approached gradually: two favourites still differ
WISH = {1.0: 0.6, -0.5: -0.5, -1.0: -1.0}  # what you said you want more or less of, on the −1…+1 scale of what's learned
MILD_NO = -0.5  # × without a reason: not this one, which says a little about others like it
ABOVE_LEVEL = frozenset({"stretch", "too_hard"})
OTHER_LANGUAGES = 0.3  # what you like in one language counts this much, faintly, in the others (formats, subjects, lengths)
DRAW_SHARE = 0.5  # how much of a channel's daily Thompson draw reaches the ranking (the rest is its posterior mean)
TOPIC_RANKS = (400, 40000)  # frequency ranks that carry topics (common grammar words and rare names left out)
TOPIC_TERMS = 80  # strongest topic words kept per item
MAX_DOC_SHARE = 0.3
FILLERS = ("ähm", "äh", "hm", "mhm", "okay", "ok", "genau", "eh", "este", "pues", "bueno", "vale", "えー", "えっと", "あの", "まあ", "うん")
# topics are carried by nouns, verbs and adjectives; names, fillers (ähm), numbers and the like are left out
TOPIC_FILTER = "l.is_proper = 0 AND l.pos IN ('NOUN', 'VERB', 'ADJ', 'ADV', '')"
CACHE_SECONDS = 90.0
WATCH_TYPES = {"youtube", "video", "audio", "podcast_episode"}
# topics: how the long-term, lately, nearest-liked and nearest-disliked views add up. Topic vectors are spread over up to
# 80 words, so closeness is small: two unrelated items ≈ 0–0.03, two on the same subject ≈ 0.1–0.25, a re-upload of the
# same video ≈ 0.6 and more (measured on a real library)
TOPIC_MIX = {"long": 1.0, "lately": 0.8, "nearest": 1.6, "avoid": 1.6}
LATELY_HALF_LIFE_DAYS, LATELY_DAYS = 7.0, 60.0
ANCHORS, ANCHOR_HALF_LIFE_DAYS, AVOID_HALF_LIFE_DAYS = 24, 45.0, 60.0
BECAUSE_MIN = 0.12  # closeness to one thing you enjoyed that's worth saying "because you watched …"
DUPLICATE_MIN, DUPLICATE_COST = 0.6, 0.5  # this close to something you've watched, from another channel: likely the same
NEW_TRY_PRIOR = (1.0, 1.0)  # Beta prior on enjoying the first thing you try from a channel or show
SHARE_HALF_LIFE_DAYS = 45.0  # time spent per kind of content, and the native share
NATIVE_RANGE = (0.3, 0.8)
PASSED_WEIGHT = 0.15  # a card passed by (shown, never opened) is weak evidence against its format and audience
LIKED = 1.3  # a thumbs up: as strong as watching all of it and coming back
EXPLORE_RANGE = (4, 8)
KINDS = ("video", "podcast", "reading", "manga")
VERBS = {"video": "watched", "podcast": "listened to", "reading": "read", "manga": "read"}


def length_bucket(item_type: str, duration_sec: int | None, word_count: int | None) -> str | None:
    if item_type in WATCH_TYPES:
        if not duration_sec:
            return None
        minutes = duration_sec / 60
        for limit, name in ((6, "under 6 min"), (12, "6–12 min"), (20, "12–20 min"), (35, "20–35 min")):
            if minutes < limit:
                return name
        return "over 35 min"
    if not word_count:
        return None
    for limit, name in ((400, "short (under 400 words)"), (1000, "medium (400–1,000 words)"), (2500, "long (1,000–2,500 words)")):
        if word_count < limit:
            return name
    return "very long (2,500+ words)"


def owner_of(item_type: str, creator: str | None, site: str | None) -> str | None:
    """The channel (videos) or site (reading) an item belongs to."""
    return (creator if item_type in WATCH_TYPES else site or creator) or None


def kind_of_type(item_type: str | None) -> str:
    """video, podcast, reading or manga (the same as recommend.kind_of)."""
    if item_type == "manga_volume":
        return "manga"
    if item_type == "podcast_episode":
        return "podcast"
    if item_type in ("epub", "pdf", "article", "text"):
        return "reading"
    return "video"


def format_of(item: dict[str, Any], learner_owners: frozenset[str] = frozenset()) -> tuple[str, str | None]:
    """(audience, format) of an item: the labels the lists are varied by (services/variety.py)."""
    from app.services import variety

    if "audience" in item and "format" in item:
        return item.get("audience") or "native", item.get("format")
    return variety.classify(item, learner_owners)


NOT_ABOUT_TASTE = frozenset({"hard", "easy", "channel", "subject", "format"})


def _left_as_too_hard(item: dict[str, Any], value: float) -> bool:
    """Left early, and above your level: the level is the likelier reason, so it says nothing about your taste."""
    return value < 0 and (item.get("band") in ABOVE_LEVEL or (item.get("rated") or 0) >= 4)


def engagement(item: dict[str, Any]) -> float | None:
    """From −1 (didn't like it) to +1.3 (liked it, or watched all of it and came back). A like or dislike you gave
    outweighs what the time spent suggests."""
    opinion = item.get("opinion")
    if opinion == "dislike":
        return -1.0
    if item["dismissed_by_you"]:
        # "too hard", "too easy", or a channel or subject you turned down as such (services/feedback.py keeps those):
        # nothing about whether you'd like others like it
        return None if item.get("dismiss_reason") in NOT_ABOUT_TASTE else MILD_NO
    if opinion == "like":
        return LIKED
    seconds = item["seconds"] or 0
    if item.get("marked") and seconds < 60:
        # "already watched / read" without doing it here: you chose it somewhere, but nothing says how much you liked it
        return 0.4
    if item["type"] in WATCH_TYPES:
        if not seconds and not item["opened"]:
            return None
        duration = item["duration_sec"] or 600
        share = seconds / duration
        e = 1.0 if share >= 0.6 or item["status"] == "finished" else 0.5 if share >= 0.3 else 0.0 if share >= 0.1 else -0.4
        if item["sessions"] >= 2 and share >= 0.3:
            e += 0.3
        return None if _left_as_too_hard(item, e) else e
    progress = item["progress"] or 0
    if item["status"] == "finished" or progress >= 0.6:
        return 1.0
    if seconds >= 300 or progress >= 0.25:
        return 0.5
    if item["opened"] and seconds < 60:
        return None if _left_as_too_hard(item, -0.3) else -0.3
    return 0.0 if item["opened"] else None


def _days_since(when: str | None, now: Any) -> float:
    if not when:
        return 0.0
    try:
        return max(0.0, (now - from_iso(when)).total_seconds() / 86400)
    except ValueError:
        return 0.0


def _dot(a: dict[int, float] | None, b: dict[int, float] | None) -> float:
    if not a or not b:
        return 0.0
    if len(a) > len(b):
        a, b = b, a
    return sum(v * b.get(k, 0.0) for k, v in a.items())


def _hash(text_: str) -> int:
    """FNV-1a over UTF-8, finished with a mix so near-alike names land far apart (the phone draws the same: ranking.ts)."""
    h = 2166136261
    for byte in text_.encode("utf-8"):
        h = ((h ^ byte) * 16777619) & 0xFFFFFFFF
    h ^= h >> 16
    h = (h * 0x85EBCA6B) & 0xFFFFFFFF
    h ^= h >> 13
    h = (h * 0xC2B2AE35) & 0xFFFFFFFF
    return h ^ (h >> 16)


def daily_draw(lang: str, key: str, day: str, alpha: float, beta: float) -> float:
    """A draw from a Beta(α, β) belief, the same all day and on every device, on a scale of −1 to +1: the belief's mean
    plus its spread times a bell-shaped number taken from the name and the date."""
    u = (_hash(f"{lang}|{key}|{day}") + 0.5) / 4294967296
    z = max(-2.5, min(2.5, math.log(u / (1 - u)) * math.sqrt(3) / math.pi))
    total = alpha + beta
    mean, spread = alpha / total, math.sqrt(alpha * beta / (total * total * (total + 1)))
    return 2 * max(0.0, min(1.0, mean + z * spread)) - 1


def soft_limit(raw: float) -> float:
    return CEILING * math.tanh(raw / CEILING)


def stated(learned: float, weight: float | None) -> float:
    """What's learned, moved by what you said: "more" never ends below neutral, "less" never above it."""
    if not weight:
        return learned
    wish = WISH.get(weight, max(-1.0, min(1.0, weight)))
    return min(1.0, max(learned, 0.0) + wish) if wish > 0 else max(-1.0, min(learned, 0.0) + wish)


@dataclass
class Anchor:
    """One thing you enjoyed (or turned away from), kept on its own as an interest."""

    item_id: int
    title: str
    kind: str
    owner: str  # name_key of its channel, show or site ('' if none)
    weight: float  # recency × how much you engaged
    vector: dict[int, float]


def _index(anchors: list[Anchor]) -> dict[int, list[tuple[int, float]]]:
    out: dict[int, list[tuple[int, float]]] = defaultdict(list)
    for n, anchor in enumerate(anchors):
        for lex, value in anchor.vector.items():
            out[lex].append((n, value))
    return dict(out)


def _nearest(anchors: list[Anchor], index: dict[int, list[tuple[int, float]]], vector: dict[int, float] | None,
             exclude: int | None) -> tuple[float, Anchor | None]:
    """The anchor this vector is closest to (closeness × the anchor's weight), and that closeness."""
    if not vector or not anchors:
        return 0.0, None
    closeness = [0.0] * len(anchors)
    for lex, value in vector.items():
        for n, other in index.get(lex, ()):
            closeness[n] += value * other
    best, best_value = None, 0.0
    for n, close in enumerate(closeness):
        anchor = anchors[n]
        if close <= 0 or anchor.item_id == exclude:
            continue
        if close * anchor.weight > best_value:
            best, best_value = n, close * anchor.weight
    return (closeness[best], anchors[best]) if best is not None else (0.0, None)


@dataclass
class TasteProfile:
    lang: str
    channels: dict[str, float] = field(default_factory=dict)
    channel_names: dict[str, str] = field(default_factory=dict)
    channel_evidence: dict[str, float] = field(default_factory=dict)
    channel_beliefs: dict[str, tuple[float, float]] = field(default_factory=dict)  # Beta(α, β) of enjoying the next one
    day: str = ""
    lengths: dict[str, float] = field(default_factory=dict)
    formats: dict[str, float] = field(default_factory=dict)
    format_evidence: dict[str, float] = field(default_factory=dict)
    subjects: dict[str, float] = field(default_factory=dict)
    mix: dict[str, dict[str, float]] = field(default_factory=dict)  # {"format": {...}, "subject": {...}}: shares of your time
    wishes: dict[str, dict[str, float]] = field(default_factory=dict)  # what you said (services/preferences.py)
    surprise: str = "balanced"
    kind_minutes: dict[str, float] = field(default_factory=dict)  # recent minutes per kind (half-life 45 days)
    native_share: float = 0.5  # the share of native content the lists aim for
    native_evidence: float = 0.0
    explore_every: int = 7
    novelty: float | None = None  # how often the first thing you tried from a new channel or show worked out
    topics: dict[int, float] = field(default_factory=dict)
    lately: dict[int, float] = field(default_factory=dict)  # topics of the last weeks
    topic_words: list[str] = field(default_factory=list)
    lately_words: list[str] = field(default_factory=list)
    anchors: list[Anchor] = field(default_factory=list)
    avoid: list[Anchor] = field(default_factory=list)
    idf: dict[int, float] = field(default_factory=dict)
    signals: int = 0
    learner_owners: frozenset[str] = frozenset()
    _draws: dict[str, float] = field(default_factory=dict)  # today's draw per channel: the same for all its items
    _anchor_index: dict[int, list[tuple[int, float]]] = field(default_factory=dict)
    _avoid_index: dict[int, list[tuple[int, float]]] = field(default_factory=dict)

    def channel_affinity(self, name: str | None) -> float:
        return self.channels.get(name_key(name), 0.0)

    def knows_channel(self, name: str | None) -> bool:
        return name_key(name) in self.channels

    def sampled_channel(self, name: str | None) -> float:
        """Today's draw from the channel's belief, from −1 (won't enjoy it) to +1. The same all day, so lists stay put."""
        if not name:
            return 0.0
        key = name_key(name)
        if key not in self._draws:
            alpha, beta = self.channel_beliefs.get(key, (PRIOR, PRIOR))
            self._draws[key] = daily_draw(self.lang, key, self.day, alpha, beta)
        return self._draws[key]

    def wish(self, kind: str, name: str | None) -> float | None:
        if not name:
            return None
        return self.wishes.get(kind, {}).get(name_key(name) if kind == "channel" else name)

    def muted(self, item: dict[str, Any]) -> bool:
        """You said never: its channel or site, its subject or its format."""
        if not self.wishes:
            return False
        owner = owner_of(item["type"], item.get("creator"), item.get("site"))
        return any(
            (weight := self.wish(kind, name)) is not None and weight <= -1.0
            for kind, name in (("channel", owner), ("subject", item.get("subject")), ("format", item.get("format")))
        )

    def leanings(self) -> dict[str, float]:
        """How much you take to each format and subject, by name, with what you said: what discovery looks for."""
        out = {}
        for kind, learned in (("format", self.formats), ("subject", self.subjects)):
            for name in {*learned, *self.wishes.get(kind, {})}:
                out[name] = stated(learned.get(name, 0.0), self.wish(kind, name))
        return out

    def similarity(self, vector: dict[int, float] | None) -> float:
        """Closeness to your long-term topics."""
        if not vector or not self.topics:
            return 0.0
        return sum(w * self.topics.get(k, 0.0) for k, w in vector.items())

    def index(self) -> None:
        self._anchor_index = _index(self.anchors)
        self._avoid_index = _index(self.avoid)

    def topic_affinity(self, vector: dict[int, float] | None, item_id: int | None = None) -> tuple[float, Anchor | None, float]:
        """(topic score, the thing you enjoyed it's closest to, how close) for a topic vector."""
        if not vector:
            return 0.0, None, 0.0
        near, anchor = _nearest(self.anchors, self._anchor_index, vector, item_id)
        away, avoided = _nearest(self.avoid, self._avoid_index, vector, item_id)
        score = (TOPIC_MIX["long"] * self.similarity(vector) + TOPIC_MIX["lately"] * _dot(vector, self.lately)
                 + TOPIC_MIX["nearest"] * near * (anchor.weight if anchor else 0.0)
                 - TOPIC_MIX["avoid"] * away * (avoided.weight if avoided else 0.0))
        return max(-0.5, min(0.8, score)), anchor, near

    def kind_share(self, kinds: tuple[str, ...] | list[str] = KINDS) -> dict[str, float]:
        """The share of your recent time each kind of content gets (equal shares until anything is known)."""
        total = sum(self.kind_minutes.get(k, 0.0) for k in kinds)
        if total <= 0:
            return {k: 1 / len(kinds) for k in kinds} if kinds else {}
        return {k: self.kind_minutes.get(k, 0.0) / total for k in kinds}

    def multiplier(self, item: dict[str, Any], vector: dict[int, float] | None = None) -> tuple[float, list[str]]:
        owner = owner_of(item["type"], item.get("creator"), item.get("site"))
        channel = self.channel_affinity(owner)
        # The daily draw explores channels you haven't settled on; it's pulled halfway toward what's known about the
        # channel, since exploring is now also done by dedicated places in the list (ranker.diversify).
        sampled = (DRAW_SHARE * self.sampled_channel(owner) + (1 - DRAW_SHARE) * channel) if self.signals >= 3 else channel
        said = {kind: self.wish(kind, name) for kind, name in (("channel", owner), ("subject", item.get("subject")))}
        sampled = stated(sampled, said["channel"])
        bucket = length_bucket(item["type"], item.get("duration_sec"), item.get("word_count"))
        length = self.lengths.get(bucket, 0.0) if bucket else 0.0
        fmt = None
        if self.formats or self.wishes.get("format"):
            fmt = format_of(item, self.learner_owners)[1] if item.get("title") or "format" in item else item.get("format")
        said["format"] = self.wish("format", fmt)
        form = stated(self.formats.get(fmt, 0.0), said["format"]) if fmt else 0.0
        subject = item.get("subject")
        about = stated(self.subjects.get(subject, 0.0), said["subject"]) if subject else 0.0
        topic, anchor, near = self.topic_affinity(vector, item.get("id"))
        # nearly the same words as something you've watched, on another channel: most likely a re-upload of it, which
        # isn't suggested (recommend._rank)
        duplicate = anchor is not None and near >= DUPLICATE_MIN and anchor.owner != name_key(owner)
        item["_copy"] = duplicate
        if duplicate:
            topic = min(topic, 0.0)
        item["_topic"] = round(topic, 3)
        trying = bool(owner) and self.signals >= 3 and not self.knows_channel(owner) and sampled > 0.3
        raw = (WEIGHTS["channel"] * sampled + WEIGHTS["length"] * length + WEIGHTS["format"] * form + WEIGHTS["subject"] * about
               + WEIGHTS["topic"] * topic
               - (DUPLICATE_COST if duplicate else 0.0))
        factor = math.exp(soft_limit(raw))
        reasons = []
        because = None  # what its words are like: said by the phone too, which gets it from here (phone_packs.py)
        for kind, name in (("channel", owner), ("subject", subject), ("format", fmt)):
            if (said[kind] or 0) > 0:
                reasons.append(f"you asked for more {'from ' if kind == 'channel' else ''}{name}")
        if channel >= 0.35 and owner:
            reasons.append(f"you often {'watch' if item['type'] in WATCH_TYPES else 'read'} {owner}")
        title = (anchor.title if len(anchor.title) <= 60 else anchor.title[:57].rstrip() + "…") if anchor else ""
        if duplicate:
            because = (f"looks a lot like “{title}”, which you've {VERBS.get(anchor.kind, 'watched')}")
        elif anchor is not None and near >= BECAUSE_MIN and topic > 0 and (anchor.owner != name_key(owner) or not reasons):
            because = (f"because you {VERBS.get(anchor.kind, 'watched')} “{title}”")
        elif topic >= 0.25:
            because = "similar to things you enjoyed"
        if because:
            reasons.append(because)
        item["_because"] = because
        if about >= 0.3 and subject and not said["subject"]:
            reasons.append(f"about something you enjoy ({subject})")
        if form >= 0.3 and fmt and not said["format"]:
            reasons.append(f"a kind you enjoy ({fmt})")
        if length >= 0.3 and bucket:
            reasons.append(f"a length you usually finish ({bucket})")
        if trying and not reasons:
            reasons.append(f"new {'channel' if item['type'] in WATCH_TYPES else 'source'} for you")
        return factor, reasons

    def summary(self, limit: int = 8) -> dict[str, Any]:
        liked = sorted(((k, v) for k, v in self.channels.items() if v > 0.05), key=lambda kv: -kv[1])[:limit]
        disliked = sorted(((k, v) for k, v in self.channels.items() if v < -0.05), key=lambda kv: kv[1])[:4]
        lengths = sorted(((k, v) for k, v in self.lengths.items() if v > 0.05), key=lambda kv: -kv[1])[:3]
        formats = sorted(((k, v) for k, v in self.formats.items() if v > 0.05), key=lambda kv: -kv[1])[:4]
        fewer = sorted(((k, v) for k, v in self.formats.items() if v < -0.05), key=lambda kv: kv[1])[:3]
        subjects = sorted(((k, v) for k, v in self.subjects.items() if v > 0.05), key=lambda kv: -kv[1])[:5]
        fewer_subjects = sorted(((k, v) for k, v in self.subjects.items() if v < -0.05), key=lambda kv: kv[1])[:3]
        shares = self.kind_share()
        return {
            "language": self.lang,
            "signals": self.signals,
            "channels": [{"name": self.channel_names.get(k, k), "affinity": round(v, 2), "evidence": round(self.channel_evidence.get(k, 0), 1)} for k, v in liked],
            "less_of": [{"name": self.channel_names.get(k, k), "affinity": round(v, 2)} for k, v in disliked],
            "lengths": [{"bucket": k, "affinity": round(v, 2)} for k, v in lengths],
            "topics": self.topic_words[:12],
            "lately": self.lately_words[:8],
            "formats": [{"format": k, "affinity": round(v, 2)} for k, v in formats],
            "fewer_formats": [{"format": k, "affinity": round(v, 2)} for k, v in fewer],
            "subjects": [{"subject": k, "affinity": round(v, 2)} for k, v in subjects],
            "fewer_subjects": [{"subject": k, "affinity": round(v, 2)} for k, v in fewer_subjects],
            "kinds": [{"kind": k, "share": round(shares[k], 3), "minutes": round(self.kind_minutes.get(k, 0.0))}
                      for k in sorted(shares, key=lambda k: -shares[k]) if self.kind_minutes.get(k, 0.0) > 0],
            "native_share": round(self.native_share, 2),
            "explore_every": self.explore_every,
        }


# ------------------------------------------------------------------ building


def _signals(conn: Connection, lang: str) -> list[dict[str, Any]]:
    rows = conn.execute(
        text(
            "SELECT ci.id, ci.type, ci.creator, json_extract(ci.metadata_json, '$.site'), ci.duration_sec, ci.word_count, "
            "ci.status, ci.progress, COALESCE(json_extract(ci.metadata_json, '$.dismissed_by_you'), 0), ci.last_opened_at, "
            "COALESCE(SUM(s.active_seconds), 0), COUNT(s.id), MAX(s.started_at), "
            "COALESCE(json_extract(ci.metadata_json, '$.dismissed_at'), json_extract(ci.metadata_json, '$.opinion_at'), "
            "ci.last_opened_at, ci.added_at), "
            "COALESCE(json_extract(ci.metadata_json, '$.marked_watched'), 0), ci.title, "
            "json_extract(ci.metadata_json, '$.audience'), MIN(s.started_at), json_extract(ci.metadata_json, '$.opinion'), "
            "json_extract(ci.metadata_json, '$.dismiss_reason'), ci.perceived_difficulty, cs.band "
            "FROM content_items ci LEFT JOIN activity_sessions s ON s.content_item_id = ci.id "
            "LEFT JOIN content_scores cs ON cs.content_item_id = ci.id "
            "WHERE ci.language_code = :l AND (s.id IS NOT NULL OR ci.last_opened_at IS NOT NULL "
            "OR json_extract(ci.metadata_json, '$.dismissed_by_you') = 1 "
            "OR json_extract(ci.metadata_json, '$.opinion') IS NOT NULL "
            "OR json_extract(ci.metadata_json, '$.marked_watched') = 1) GROUP BY ci.id"
        ),
        {"l": lang},
    ).all()
    keys = ("id", "type", "creator", "site", "duration_sec", "word_count", "status", "progress", "dismissed_by_you", "last_opened_at",
            "seconds", "sessions", "last_session", "other_time", "marked", "title", "_meta_audience", "first_session", "opinion", "dismiss_reason",
            "rated", "band")
    out = []
    for row in rows:
        item = dict(zip(keys, row))
        item["opened"] = item["last_opened_at"] is not None
        out.append(item)
    return out


def _passed(conn: Connection, lang: str) -> list[dict[str, Any]]:
    """Cards you were shown more than twice and never opened: weak evidence about what you don't reach for."""
    rows = conn.execute(
        text(
            "SELECT ci.type, ci.title, ci.creator, json_extract(ci.metadata_json, '$.site'), "
            "json_extract(ci.metadata_json, '$.audience'), ii.shown, ii.last_shown_at FROM item_impressions ii "
            "JOIN content_items ci ON ci.id = ii.content_item_id WHERE ci.language_code = :l AND ii.shown > 2 "
            "AND ci.last_opened_at IS NULL AND NOT EXISTS (SELECT 1 FROM activity_sessions s WHERE s.content_item_id = ci.id)"
        ),
        {"l": lang},
    ).all()
    keys = ("type", "title", "creator", "site", "_meta_audience", "shown", "last_shown_at")
    return [dict(zip(keys, row)) for row in rows]


_IDF: dict[tuple[str, str], tuple[tuple, dict[int, float]]] = {}


def _idf(conn: Connection, lang: str) -> dict[int, float]:
    """How telling each topic word is. Counting them reads every word of every item, so it's kept until something new
    has been analysed (or removed) in the language."""
    version = tuple(
        conn.execute(
            text(
                "SELECT COUNT(*), MAX(ca.analyzed_at), MAX(ci.id) FROM content_items ci "
                "JOIN content_analysis ca ON ca.content_item_id = ci.id WHERE ci.language_code = :l"
            ),
            {"l": lang},
        ).one()
    )
    key = (str(conn.engine.url), lang)
    known = _IDF.get(key)
    if known and known[0] == version and version[0]:
        return known[1]
    found = _count_idf(conn, lang)
    _IDF[key] = (version, found)
    return found


def _count_idf(conn: Connection, lang: str) -> dict[int, float]:
    rows = conn.execute(
        text(
            "SELECT cl.lexeme_id, COUNT(*) FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id "
            "JOIN lexemes l ON l.id = cl.lexeme_id WHERE ci.language_code = :l AND l.freq_rank BETWEEN :a AND :b "
            f"AND {TOPIC_FILTER} GROUP BY cl.lexeme_id"
        ),
        {"l": lang, "a": TOPIC_RANKS[0], "b": TOPIC_RANKS[1]},
    ).all()
    docs = conn.execute(
        text("SELECT COUNT(DISTINCT cl.content_item_id) FROM content_lemmas cl JOIN content_items ci ON ci.id = cl.content_item_id WHERE ci.language_code = :l"),
        {"l": lang},
    ).scalar() or 1
    fillers = {
        r[0]
        for r in conn.execute(
            text(f"SELECT id FROM lexemes WHERE language_code = :l AND lower(lemma) IN ({', '.join(repr(w) for w in FILLERS)})"),
            {"l": lang},
        ).all()
    }
    # a word in most of your videos (a presenter's name, a filler) says nothing about the topic
    return {lex: math.log((docs + 1) / (df + 1)) + 1 for lex, df in rows if df / docs <= MAX_DOC_SHARE and lex not in fillers}


def vectors(conn: Connection, item_ids: list[int], idf: dict[int, float]) -> dict[int, dict[int, float]]:
    """Unit-length topic vectors (tf·idf over topic words) for these items."""
    raw: dict[int, list[tuple[int, float]]] = defaultdict(list)
    for start in range(0, len(item_ids), 400):
        chunk = item_ids[start : start + 400]
        # straight from SQLite: these are the most rows the app ever reads at once, and the wrapping costs more than they do
        rows = conn.connection.cursor().execute(
            f"SELECT cl.content_item_id, cl.lexeme_id, cl.count FROM content_lemmas cl JOIN lexemes l ON l.id = cl.lexeme_id "
            f"WHERE cl.content_item_id IN ({','.join(str(int(i)) for i in chunk)}) AND l.freq_rank BETWEEN ? AND ? "
            f"AND {TOPIC_FILTER}",
            TOPIC_RANKS,
        )
        for item_id, lex, count in rows:
            if lex in idf:
                raw[item_id].append((lex, (1 + math.log(count)) * idf[lex]))
    out = {}
    for item_id, terms in raw.items():
        terms.sort(key=lambda t: -t[1])
        terms = terms[:TOPIC_TERMS]
        norm = math.sqrt(sum(w * w for _, w in terms)) or 1.0
        out[item_id] = {lex: w / norm for lex, w in terms}
    return out


def _unit(weights: dict[int, float]) -> dict[int, float]:
    norm = math.sqrt(sum(v * v for v in weights.values())) or 1.0
    return {k: v / norm for k, v in weights.items() if abs(v / norm) >= 0.005}


def _words(conn: Connection, topics: dict[int, float], count: int = 25) -> list[str]:
    top = sorted((k for k, v in topics.items() if v > 0), key=lambda k: -topics[k])[:count]
    if not top:
        return []
    names = dict(conn.execute(text(f"SELECT id, lemma FROM lexemes WHERE id IN ({','.join(str(k) for k in top)})")).all())
    seen: set[str] = set()
    out = []
    for k in top:
        word = names.get(k)
        if word and word.casefold() not in seen and word.isalpha():
            seen.add(word.casefold())
            out.append(word)
    return out


def build(conn: Connection, lang: str) -> TasteProfile:
    from app.services import preferences, subjects, variety
    from app.services.ranker import skipped_owners

    now = utc_now()
    profile = TasteProfile(lang, day=now.strftime("%Y-%m-%d"))
    profile.learner_owners = variety.learner_owners(conn, lang)
    profile.wishes = preferences.weights(conn, lang)
    profile.surprise = preferences.surprise(conn)
    alphas: dict[str, float] = defaultdict(lambda: PRIOR)
    betas: dict[str, float] = defaultdict(lambda: PRIOR)
    signals = _signals(conn, lang)
    subjects.label(conn, lang, signals)
    channel_sum: dict[str, float] = defaultdict(float)
    channel_weight: dict[str, float] = defaultdict(float)
    length_sum: dict[str, float] = defaultdict(float)
    length_weight: dict[str, float] = defaultdict(float)
    format_sum: dict[str, float] = defaultdict(float)
    format_weight: dict[str, float] = defaultdict(float)
    subject_sum: dict[str, float] = defaultdict(float)
    subject_weight: dict[str, float] = defaultdict(float)
    mix: dict[str, dict[str, float]] = {"format": defaultdict(float), "subject": defaultdict(float)}
    kind_minutes: dict[str, float] = defaultdict(float)
    audience_enjoyed: dict[str, float] = defaultdict(float)
    audience_weight: dict[str, float] = defaultdict(float)
    weighted: list[tuple[int, float]] = []
    lately: list[tuple[int, float]] = []
    liked: list[tuple[float, dict[str, Any], float]] = []  # (age, item, weight)
    disliked: list[tuple[float, dict[str, Any], float]] = []
    first_seen: dict[str, str] = {}  # when you first spent time on each channel or show
    for item in signals:
        owner = owner_of(item["type"], item["creator"], item["site"])
        if owner and item["first_session"]:
            key = name_key(owner)
            if key not in first_seen or item["first_session"] < first_seen[key]:
                first_seen[key] = item["first_session"]
    tried_new, liked_new = NEW_TRY_PRIOR[0] + NEW_TRY_PRIOR[1], NEW_TRY_PRIOR[0]
    for item in signals:
        e = engagement(item)
        if e is None:
            continue
        when = item["last_session"] or item["other_time"]
        age = _days_since(when, now)
        w = 0.5 ** (age / HALF_LIFE_DAYS)
        profile.signals += 1
        owner = owner_of(item["type"], item["creator"], item["site"])
        enjoyed = max(0.0, min(1.0, (e + 1) / 2.3))  # −1 → 0, +1.3 → 1
        if owner:
            key = name_key(owner)
            profile.channel_names.setdefault(key, owner)
            channel_sum[key] += w * e
            channel_weight[key] += w
            alphas[key] += w * enjoyed
            betas[key] += w * (1 - enjoyed)
        bucket = length_bucket(item["type"], item["duration_sec"], item["word_count"])
        if bucket:
            length_sum[bucket] += w * e
            length_weight[bucket] += w
        audience, fmt = format_of(item, profile.learner_owners)
        if fmt:
            format_sum[fmt] += w * e
            format_weight[fmt] += w
        if item["subject"]:
            subject_sum[item["subject"]] += w * e
            subject_weight[item["subject"]] += w
        share_w = 0.5 ** (age / SHARE_HALF_LIFE_DAYS)
        audience_enjoyed[audience] += share_w * enjoyed
        audience_weight[audience] += share_w
        kind = kind_of_type(item["type"])
        seconds = item["seconds"] or 0
        if item.get("marked") and seconds < 60:
            seconds = 0.5 * (item["duration_sec"] or (item["word_count"] or 0) / 150 * 60)
        if item["duration_sec"]:
            seconds = min(seconds, 1.5 * item["duration_sec"])
        spent = share_w * min(seconds, 2 * 3600) / 60
        kind_minutes[kind] += spent
        for trait, name in (("format", fmt), ("subject", item["subject"])):
            if name:
                mix[trait][name] += spent
        if owner and item["first_session"] and first_seen.get(name_key(owner)) == item["first_session"]:
            # the first thing you tried from this channel or show: did it work out?
            tried_new += w
            liked_new += w * (1.0 if e >= 0.5 else 0.0)
        if e != 0:
            weighted.append((item["id"], w * e))
            if age <= LATELY_DAYS:
                lately.append((item["id"], 0.5 ** (age / LATELY_HALF_LIFE_DAYS) * e))
        if e >= 0.5:
            liked.append((age, item, 0.5 ** (age / ANCHOR_HALF_LIFE_DAYS) * min(1.0, e)))
        elif e <= -0.3:
            disliked.append((age, item, 0.5 ** (age / AVOID_HALF_LIFE_DAYS) * min(1.0, -e)))
    # cards passed by again and again: weakly against their format and their audience
    for card in _passed(conn, lang):
        share_w = 0.5 ** (_days_since(card["last_shown_at"], now) / SHARE_HALF_LIFE_DAYS)
        weight = PASSED_WEIGHT * min(int(card["shown"] or 0) - 2, 3) * share_w
        audience, fmt = format_of(card, profile.learner_owners)
        audience_weight[audience] += weight
        if fmt:
            format_sum[fmt] -= 0.3 * weight
            format_weight[fmt] += weight
    # what you like in your other languages, faintly: a new language starts from more than nothing
    others = [r[0] for r in conn.execute(text("SELECT DISTINCT language_code FROM activity_sessions WHERE language_code <> :l"), {"l": lang})]
    for other in others:
        elsewhere = _signals(conn, other)
        subjects.label(conn, other, elsewhere)
        owners = variety.learner_owners(conn, other)
        for item in elsewhere:
            e = engagement(item)
            if e is None:
                continue
            w = OTHER_LANGUAGES * 0.5 ** (_days_since(item["last_session"] or item["other_time"], now) / HALF_LIFE_DAYS)
            for name, sums, weights in (
                (length_bucket(item["type"], item["duration_sec"], item["word_count"]), length_sum, length_weight),
                (format_of(item, owners)[1], format_sum, format_weight), (item["subject"], subject_sum, subject_weight),
            ):
                if name:
                    sums[name] += w * e
                    weights[name] += w
    skipped = skipped_owners(conn, lang)  # cards passed by again and again count against their channel
    for key, weight in skipped.items():
        betas[key] += weight
        channel_sum[key] -= weight
    profile.channels = {
        k: max(-1.0, min(1.0, channel_sum[k] / (channel_weight[k] + skipped.get(k, 0.0) + CHANNEL_SHRINK))) for k in channel_sum
    }
    profile.channel_beliefs = {k: (alphas[k], betas[k]) for k in set(alphas) | set(betas)}
    profile.channel_evidence = dict(channel_weight)
    profile.lengths = {k: max(-1.0, min(1.0, length_sum[k] / (length_weight[k] + LENGTH_SHRINK))) for k in length_sum}
    profile.formats = {k: max(-1.0, min(1.0, format_sum[k] / (format_weight[k] + FORMAT_SHRINK))) for k in format_sum}
    profile.format_evidence = dict(format_weight)
    profile.subjects = {k: max(-1.0, min(1.0, subject_sum[k] / (subject_weight[k] + FORMAT_SHRINK))) for k in subject_sum}
    profile.mix = {trait: {k: round(v, 1) for k, v in minutes.items() if v > 0} for trait, minutes in mix.items()}
    profile.kind_minutes = {k: round(v, 1) for k, v in kind_minutes.items() if v > 0}
    # native share: how readily you take to each (enjoyed per card opened or passed by), not how much of each you saw
    rate = {a: (audience_enjoyed[a] + 1.0) / (audience_weight[a] + 2.0) for a in ("native", "learner")}
    profile.native_share = max(NATIVE_RANGE[0], min(NATIVE_RANGE[1], rate["native"] / (rate["native"] + rate["learner"])))
    profile.native_evidence = round(audience_weight["native"] + audience_weight["learner"], 1)
    # exploring: how often the first thing you tried from a new channel or show worked out. Measured on what you did try
    # (not on how many new ones you were shown), so a list that explored little doesn't teach itself to explore less.
    # Every 5th place until there are 8 signals; then every 4th if new finds usually work out for you, every 8th if
    # they rarely do (every 6th at even odds).
    profile.novelty = liked_new / tried_new
    span = EXPLORE_RANGE[1] - EXPLORE_RANGE[0]
    profile.explore_every = 5 if profile.signals < 8 else round(EXPLORE_RANGE[1] - span * profile.novelty)

    # topics: the weighted sum of the topic vectors of what you engaged with, all along and lately; and each thing
    # you enjoyed (or turned away from) recently on its own
    profile.idf = _idf(conn, lang)
    liked.sort(key=lambda entry: entry[0])
    disliked.sort(key=lambda entry: entry[0])
    keep_liked, keep_disliked = liked[:ANCHORS], disliked[:ANCHORS]
    ids = {i for i, _ in weighted} | {entry[1]["id"] for entry in keep_liked + keep_disliked}
    item_vectors = vectors(conn, sorted(ids), profile.idf) if profile.idf else {}
    topics: dict[int, float] = defaultdict(float)
    for item_id, weight in weighted:
        for lex, value in item_vectors.get(item_id, {}).items():
            topics[lex] += weight * value
    recent: dict[int, float] = defaultdict(float)
    for item_id, weight in lately:
        for lex, value in item_vectors.get(item_id, {}).items():
            recent[lex] += weight * value
    profile.topics = _unit(topics)
    profile.lately = _unit(recent)

    def anchor(entry: tuple[float, dict[str, Any], float]) -> Anchor | None:
        _age, item, weight = entry
        vector = item_vectors.get(item["id"])
        if not vector:
            return None
        owner = owner_of(item["type"], item["creator"], item["site"])
        return Anchor(item["id"], str(item["title"] or ""), kind_of_type(item["type"]), name_key(owner or ""), weight, vector)

    profile.anchors = [a for a in map(anchor, keep_liked) if a]
    profile.avoid = [a for a in map(anchor, keep_disliked) if a]
    profile.index()
    profile.topic_words = _words(conn, profile.topics)
    profile.lately_words = [w for w in _words(conn, profile.lately, 15) if w not in profile.topic_words[:6]]
    return profile


# ------------------------------------------------------------------ cache

_CACHE: dict[str, tuple[float, TasteProfile]] = {}
_VECTORS: dict[int, dict[int, float]] = {}
_BUILDING = Lock()  # Today asks for several lists at once: one of them works the taste out, the others wait for it


def profile(conn: Connection, lang: str) -> TasteProfile:
    cached = _CACHE.get(lang)
    if cached and time.monotonic() - cached[0] < CACHE_SECONDS:
        return cached[1]
    with _BUILDING:
        cached = _CACHE.get(lang)
        if cached and time.monotonic() - cached[0] < CACHE_SECONDS:
            return cached[1]
        built = build(conn, lang)
        _CACHE[lang] = (time.monotonic(), built)
        return built


def item_vectors(conn: Connection, item_ids: list[int], idf: dict[int, float]) -> dict[int, dict[int, float]]:
    missing = [i for i in item_ids if i not in _VECTORS]
    if missing:
        found = vectors(conn, missing, idf)
        for item_id in missing:
            _VECTORS[item_id] = found.get(item_id, {})
        if len(_VECTORS) > 20000:
            _VECTORS.clear()
    return {i: _VECTORS.get(i, {}) for i in item_ids}


def invalidate(lang: str | None = None, item_id: int | None = None) -> None:
    if lang is None:
        _CACHE.clear()
    else:
        _CACHE.pop(lang, None)
    if item_id is not None:
        _VECTORS.pop(item_id, None)


def explain(conn: Connection, lang: str) -> dict[str, Any]:
    return profile(conn, lang).summary()
