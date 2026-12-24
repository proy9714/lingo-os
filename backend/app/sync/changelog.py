"""The change log: every change to your own data, recorded by the database itself (docs/SYNC.md).

Each device keeps a full copy of your data and records, in `change_log`, every row of it that it inserts, updates
or deletes. Another device that receives those entries and replays them ends up with the same data, without any
machine in the middle.

Three ideas carry it:

* **The database records the changes.** Triggers on every synced table (generated below, installed by migration
  0009) write the entry in the same transaction as the change, so no code path can forget to.
* **Rows are named the same way on every device.** Local row numbers differ between devices, so an entry names a
  row by a global key: a natural one where the table has it (a language's code, a word's language + lemma +
  reading, a setting's key), otherwise a random id kept with the row (`gid`, or the existing `client_uuid`).
  References to other rows are written with those keys too.
* **Entries are ordered by a hybrid logical clock** (app/sync/hlc.py), kept in `sync_clock` and advanced by the
  triggers themselves: wall-clock milliseconds, a counter, and the device id. Its text sorts in the order the
  changes happened, and it is unique, so it doubles as the entry's id.

What is NOT in the log: words' dictionary data (`lexemes`, recreated from their key), the bodies of content (texts,
transcripts, manga pages: they travel as files), numbers each device recomputes (scores), and things that belong to
one machine (jobs, AI cache and usage, imports, pairing, the settings listed in DEVICE_SETTINGS).
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy import Connection, text
from sqlalchemy.exc import IntegrityError

LOG_TABLE = "change_log"
CLOCK_TABLE = "sync_clock"
TRIGGER_PREFIX = "cl_"


@dataclass(frozen=True)
class Target:
    """How a row that other rows point at is named on every device."""

    table: str
    columns: tuple[str, ...]


TARGETS: dict[str, Target] = {
    "lexeme": Target("lexemes", ("language_code", "lemma", "reading")),
    "content_item": Target("content_items", ("gid",)),
    "collection": Target("collections", ("gid",)),
    "content_source": Target("content_sources", ("kind", "target")),
    "activity_session": Target("activity_sessions", ("client_uuid",)),
    "grammar_point": Target("grammar_points", ("key",)),
    "assessment": Target("assessments", ("client_uuid",)),
    "shadow_clip": Target("shadow_clips", ("gid",)),
    "tutor_session": Target("tutor_sessions", ("client_uuid",)),
    "tutor_message": Target("tutor_messages", ("client_uuid",)),
    "progress_report": Target("progress_reports", ("gid",)),
    "tutor_instruction": Target("tutor_instructions", ("language_code", "version")),
}


@dataclass(frozen=True)
class Entity:
    """A synced table. Every column syncs except `id` and those listed in `local`."""

    table: str
    key: tuple[str, ...]                                   # local columns naming the row on every device
    refs: dict[str, str] = field(default_factory=dict)     # column -> TARGETS name
    local: tuple[str, ...] = ()                            # columns that stay on this device
    assign: str | None = None                              # gets a random id when a row arrives without one
    only: str | None = None                                # SQL condition on the row (alias X) for rows that sync
    assign_sql: str = "lower(hex(randomblob(16)))"         # how that id is made (bare column names allowed)
    sums: tuple[str, ...] = ()                             # counters: changes on two devices add up
    maxes: dict[str, tuple[str, ...]] = field(default_factory=dict)  # never go backwards; companions follow the winner
    # A row's natural global id (SQL over its own columns, NULL when it has none): the same show followed on two devices
    # is then one row. Rows carrying another id move to it (`canonicalize`), with what points at them (`moves`, as
    # (table, column)); when two rows become one, the `keep_max` columns keep the larger value.
    natural: str | None = None
    moves: tuple[tuple[str, str], ...] = ()
    keep_max: tuple[str, ...] = ()


# Settings that describe this machine or its own background work, not you.
DEVICE_SETTINGS = (
    "sync.*", "whisper.*", "tts.*", "ai.*", "discover.*", "youtube.*", "feed_stats.*",
    "ci_wiki.*", "catalog.*", "daily.*", "backup.*",
)
_SETTING_FILTER = "NOT (" + " OR ".join(f"X.key GLOB '{pattern}'" for pattern in DEVICE_SETTINGS) + ")"

# A show is its feed address, a saved playlist its address; a channel or a manga series (no address) its title. Your own
# lists ('custom') are each their own, however they're named.
COLLECTION_ID = (
    "CASE WHEN kind <> 'custom' THEN 'c' || lower(hex(language_code || '|' || kind || '|' || COALESCE(source_url, title))) END"
)

# In dependency order: a row comes after the rows it points at.
ENTITIES: tuple[Entity, ...] = (
    Entity("languages", ("code",)),
    Entity("app_settings", ("key",), only=_SETTING_FILTER),
    Entity("content_sources", ("kind", "target"), local=("last_fetched_at", "last_status")),
    Entity(
        "collections", ("gid",), assign="gid", assign_sql=f"COALESCE({COLLECTION_ID}, lower(hex(randomblob(16))))",
        natural=COLLECTION_ID, moves=(("content_items", "collection_id"),), keep_max=("subscribed",),
    ),
    Entity(
        "content_items", ("gid",), assign="gid",
        # where a file is kept is each device's own business: files travel by their hash (content_files), never by a path
        local=("progress_hlc", "local_path", "cover_path"),
        refs={"collection_id": "collection", "source_id": "content_source"},
        # the same video or article found on two devices is the same row: its id comes from where it's from
        assign_sql="CASE WHEN external_id IS NOT NULL THEN 'x' || lower(hex(source || '|' || external_id)) "
        "ELSE lower(hex(randomblob(16))) END",
        maxes={"progress": ("position_ref",)},
    ),
    # the paragraphs of a text or article you added (on the phone too, phase 5), so every device can read it; the
    # rest of the library's text (subtitles, books) comes from the files and services each device has
    Entity(
        "content_chunks", ("content_item_id", "seq"), refs={"content_item_id": "content_item"},
        only="X.content_item_id IN (SELECT id FROM content_items WHERE origin = 'user_added' AND type IN ('text', 'article'))",
    ),
    Entity("proficiency_profiles", ("language_code",)),
    Entity("progress_reports", ("gid",), assign="gid"),
    Entity("profile_snapshots", ("language_code", "profile_version"), refs={"report_id": "progress_report"}),
    Entity("tutor_instructions", ("language_code", "version"), refs={"report_id": "progress_report"}),
    Entity("goals", ("gid",), assign="gid"),
    Entity("interests", ("language_code", "topic")),
    Entity("skill_estimates", ("language_code", "skill")),
    Entity("assessments", ("client_uuid",), assign="client_uuid"),
    Entity("assessment_items", ("assessment_id", "seq"), refs={"assessment_id": "assessment", "lexeme_id": "lexeme"}),
    Entity(
        "activity_sessions", ("client_uuid",), assign="client_uuid", local=("import_batch_id",),
        refs={"content_item_id": "content_item"}, sums=("lookups", "words_saved"),
    ),
    Entity(
        "user_words", ("lexeme_id",), refs={"lexeme_id": "lexeme"}, local=("updated_hlc",),
        sums=("exposures", "lookups", "tutor_heard", "tutor_used_ok"),
    ),
    Entity(
        "word_contexts", ("client_uuid",), assign="client_uuid",
        refs={"lexeme_id": "lexeme", "content_item_id": "content_item"},
    ),
    Entity(
        "word_events", ("client_uuid",), assign="client_uuid",
        refs={"lexeme_id": "lexeme", "content_item_id": "content_item", "activity_session_id": "activity_session"},
    ),
    Entity("annotations", ("client_uuid",), assign="client_uuid", refs={"content_item_id": "content_item"}),
    Entity("item_impressions", ("content_item_id",), refs={"content_item_id": "content_item"}, sums=("shown",)),
    Entity("suggestion_log", ("client_uuid",), assign="client_uuid", refs={"content_item_id": "content_item"}),
    Entity(
        "tutor_sessions", ("client_uuid",), assign="client_uuid",
        refs={"content_item_id": "content_item", "instructions_id": "tutor_instruction", "activity_session_id": "activity_session"},
    ),
    Entity("tutor_messages", ("client_uuid",), assign="client_uuid", refs={"session_id": "tutor_session"}),
    Entity("grammar_points", ("key",)),
    Entity("user_grammar", ("grammar_point_id",), refs={"grammar_point_id": "grammar_point"}),
    Entity(
        "grammar_evidence", ("gid",), assign="gid",
        refs={"grammar_point_id": "grammar_point", "tutor_message_id": "tutor_message", "content_item_id": "content_item"},
    ),
    Entity(
        "shadow_clips", ("gid",), assign="gid", local=("cue_id",), refs={"content_item_id": "content_item"},
        sums=("practice_count",),
    ),
    Entity("shadow_attempts", ("client_uuid",), assign="client_uuid", refs={"clip_id": "shadow_clip"}),
    # work one device asks another to do, and whole files between devices (docs/PEERS.md, phase F; app/sync/blobs.py,
    # app/services/work_requests.py). Each claim is written by the one device it names, so claims never conflict.
    Entity("device_abilities", ("device",)),
    Entity("work_requests", ("content_item_id", "what"), refs={"content_item_id": "content_item"}),
    Entity(
        "work_claims", ("content_item_id", "what", "attempt", "device"), refs={"content_item_id": "content_item"},
        local=("job_id",),
    ),
    Entity("content_files", ("content_item_id", "role"), refs={"content_item_id": "content_item"}),
    Entity("manga_corrections", ("content_item_id", "page_index", "seq"), refs={"content_item_id": "content_item"}),
)
BY_TABLE = {e.table: e for e in ENTITIES}

# Every other table of lingo.db, and why it isn't in the log. A new table must be added to one list or the other
# (test_changelog.py checks).
NOT_SYNCED: dict[str, str] = {
    "lexemes": "a word's identity: recreated from its key (language, lemma, reading)",
    "transcripts": "content body: travels as files (content_files)",
    "transcript_cues": "content body: travels as files (content_files)",
    "content_fts": "search index over content_chunks",
    "manga_pages": "content body: travels as files",
    "manga_text_blocks": "content body: travels as files; your corrections sync (manga_corrections)",
    "content_analysis": "computed from the content body",
    "content_lemmas": "computed from the content body",
    "content_scores": "recomputed on each device",
    "import_batches": "an import stays on the computer that read the file (its sessions sync)",
    "import_rows": "an import stays on the computer that read the file",
    "scrape_runs": "this machine's own work",
    "jobs": "this machine's own work",
    "ai_cache": "this machine's own work",
    "ai_calls": "this machine's own work",
    "devices": "sync bookkeeping",
    "sync_log": "sync bookkeeping (the phone outbox protocol)",
    "offline_packs": "sync bookkeeping",
    "sync_clock": "sync bookkeeping",
    "change_log": "the log itself",
    "sync_aliases": "sync bookkeeping: the old global ids of rows that moved to their natural one",
    "schema_migrations": "this file's migration history",
}

# Tables that gained a `gid` column in migration 0009.
GID_TABLES = tuple(e.table for e in ENTITIES if e.assign == "gid")


def field_name(entity: Entity, column: str) -> str:
    """The name a column carries in an entry: a reference is named after what it points at
    (`source_id` -> `content_source`, `lexeme_id` -> `lexeme`)."""
    return entity.refs.get(column, column)


def _check_spec() -> None:
    for e in ENTITIES:
        refs = list(e.refs.values())
        assert len(refs) == len(set(refs)), f"{e.table}: two references to the same kind of row"
        assert all(r in TARGETS for r in refs), e.table
        assert all(k for k in e.key), e.table
        merged = [*e.sums, *e.maxes, *(c for cs in e.maxes.values() for c in cs)]
        assert len(merged) == len(set(merged)) and not set(merged) & {*e.key, *e.refs, *e.local}, e.table
        if e.natural:  # a new row gets its natural id, and only rows named by `gid` can move
            assert e.key == ("gid",) and e.assign == "gid" and e.natural in e.assign_sql, e.table


_check_spec()


# ---------------------------------------------------------------------------------------------------------------
# SQL generation (the triggers in migration 0009 come from here; tests check the database still matches)
# ---------------------------------------------------------------------------------------------------------------

NOW_MS = "CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER)"
TICK = (
    f"UPDATE {CLOCK_TABLE} SET "
    f"millis = CASE WHEN {NOW_MS} > millis THEN {NOW_MS} WHEN counter >= 9999 THEN millis + 1 ELSE millis END, "
    f"counter = CASE WHEN {NOW_MS} > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END "
    "WHERE id = 1;"
)
STAMP = "printf('%016d-%04d-%s', c.millis, c.counter, c.device)"
CAPTURING = f"(SELECT capture FROM {CLOCK_TABLE} WHERE id = 1) = 1"


def synced_columns(entity: Entity, all_columns: list[str]) -> list[str]:
    skip = {"id", *entity.local}
    cols = [c for c in all_columns if c not in skip]
    names = [field_name(entity, c) for c in cols]
    if len(names) != len(set(names)):
        raise ValueError(f"{entity.table}: a reference is named like a column ({names})")
    return cols


def _ref_value(target_name: str, value_sql: str) -> str:
    """SQL for the global name of the row `value_sql` (a local id) points at; NULL when it points nowhere."""
    target = TARGETS[target_name]
    if len(target.columns) == 1:
        return f"(SELECT {target.columns[0]} FROM {target.table} WHERE id = {value_sql})"
    cols = ", ".join(target.columns)
    return f"json((SELECT json_array({cols}) FROM {target.table} WHERE id = {value_sql}))"


def _value(entity: Entity, column: str, alias: str, as_text: frozenset[str] = frozenset()) -> str:
    ref = entity.refs.get(column)
    if ref:
        return _ref_value(ref, f"{alias}.{column}")
    # A value just computed by a JSON function (UPDATE ... SET x_json = json_set(...)) still counts as JSON inside
    # the trigger and would be nested as an object; stored, it is text. `|| ''` makes a plain text copy (CAST does not).
    return f"({alias}.{column} || '')" if column in as_text else f"{alias}.{column}"


def key_sql(entity: Entity, alias: str) -> str:
    return "json_array(" + ", ".join(_value(entity, c, alias) for c in entity.key) + ")"


def image_sql(entity: Entity, columns: list[str], alias: str, as_text: frozenset[str] = frozenset()) -> str:
    pairs = ", ".join(f"'{field_name(entity, c)}', {_value(entity, c, alias, as_text)}" for c in columns)
    return f"json_object({pairs})"


def _key_resolves(entity: Entity, alias: str) -> list[str]:
    """Conditions that the rows a key points at still exist (they may be gone in a cascading delete)."""
    out = []
    for column in entity.key:
        if column in entity.refs:
            target = TARGETS[entity.refs[column]]
            out.append(f"EXISTS (SELECT 1 FROM {target.table} WHERE id = {alias}.{column})")
    return out


def _only(entity: Entity, alias: str) -> list[str]:
    return [entity.only.replace("X.", f"{alias}.")] if entity.only else []


def _entry(entity: Entity, op: str, key: str, data: str, source: str = "") -> str:
    return (
        f"INSERT INTO {LOG_TABLE} (hlc, device_id, entity, entity_key, op, data_json) "
        f"SELECT {STAMP}, c.device, '{entity.table}', {key}, '{op}', {data} "
        f"FROM {CLOCK_TABLE} c{source} WHERE c.id = 1"
    )


def _with_id(image: str, all_columns: list[str], alias: str) -> str:
    """An inserted row also carries its row number here (`#id`): a device receiving it uses the same number when it's
    free, so links between devices (the phone asking the laptop for item 57) mostly name the same row."""
    return image[:-1] + f", '#id', {alias}.id)" if "id" in all_columns else image


def triggers_sql(entity: Entity, all_columns: list[str], text_columns: frozenset[str] = frozenset()) -> list[str]:
    """CREATE TRIGGER statements recording inserts, updates and deletes of one synced table."""
    t = entity.table
    cols = synced_columns(entity, all_columns)
    out: list[str] = []

    # Insert: give the row its global id if it came without one, then record the whole row as it now is.
    body = []
    if entity.assign:
        body.append(f"UPDATE {t} SET {entity.assign} = {entity.assign_sql} WHERE rowid = NEW.rowid AND {entity.assign} IS NULL;")
    body.append(TICK)
    body.append(_entry(entity, "insert", key_sql(entity, "r"), _with_id(image_sql(entity, cols, "r"), all_columns, "r"), f" JOIN {t} r ON r.rowid = NEW.rowid") + ";")
    when = " AND ".join([CAPTURING, *_only(entity, "NEW")])
    out.append(f"CREATE TRIGGER {TRIGGER_PREFIX}{t}_insert AFTER INSERT ON {t} WHEN {when}\nBEGIN\n  " + "\n  ".join(body) + "\nEND;")

    # Update, key unchanged: record only the columns that changed.
    same_key = " AND ".join(f"NEW.{c} IS OLD.{c}" for c in entity.key)
    changed = " OR ".join(f"NEW.{c} IS NOT OLD.{c}" for c in cols)
    # Counters also carry how much they changed (`+lookups`), so changes made on two devices add up; values that never
    # go back carry the value the change replaced (`^progress`), so a change made without seeing another can't undo it.
    extra = [(f"+{c}", f"NEW.{c} - OLD.{c}", c) for c in entity.sums if c in cols]
    extra += [(f"^{c}", f"OLD.{c}", c) for c in entity.maxes if c in cols]
    paths = [(field_name(entity, c), c) for c in cols] + [(name, c) for name, _sql, c in extra]
    removals = ", ".join(f"CASE WHEN NEW.{c} IS OLD.{c} THEN '$.\"{name}\"' ELSE '$.__' END" for name, c in paths)
    image = image_sql(entity, cols, "NEW", text_columns)
    if extra:
        image = image[:-1] + ", " + ", ".join(f"'{name}', {sql}" for name, sql, _c in extra) + ")"
    diff = f"json_remove({image}, {removals})"
    assigned = [f"OLD.{entity.assign} IS NOT NULL"] if entity.assign else []  # not the insert trigger giving the id
    when = " AND ".join([CAPTURING, *assigned, *_only(entity, "NEW"), same_key, f"({changed})"])
    body = [TICK, _entry(entity, "update", key_sql(entity, "NEW"), diff) + ";"]
    out.append(f"CREATE TRIGGER {TRIGGER_PREFIX}{t}_update AFTER UPDATE ON {t} WHEN {when}\nBEGIN\n  " + "\n  ".join(body) + "\nEND;")

    # Update that changes the key (a renamed setting, a re-pointed row): the old row goes, the new one arrives.
    when = " AND ".join([CAPTURING, *assigned, f"NOT ({same_key})"])
    body = []
    old_rows = " AND ".join([*_only(entity, "OLD"), *_key_resolves(entity, "OLD")]) or "1"
    new_rows = " AND ".join(_only(entity, "NEW")) or "1"
    body.append(TICK.replace("WHERE id = 1;", f"WHERE id = 1 AND ({old_rows});"))
    body.append(_entry(entity, "delete", key_sql(entity, "OLD"), "NULL") + f" AND ({old_rows});")
    body.append(TICK.replace("WHERE id = 1;", f"WHERE id = 1 AND ({new_rows});"))
    body.append(_entry(entity, "insert", key_sql(entity, "NEW"), image_sql(entity, cols, "NEW", text_columns)) + f" AND ({new_rows});")
    out.append(f"CREATE TRIGGER {TRIGGER_PREFIX}{t}_rekey AFTER UPDATE ON {t} WHEN {when}\nBEGIN\n  " + "\n  ".join(body) + "\nEND;")

    # Delete. When a key's own reference is already gone the row went with it (a cascade): that row's delete is
    # the deletion of what it pointed at, which is recorded and cascades the same way on the other device.
    when = " AND ".join([CAPTURING, *_only(entity, "OLD"), *_key_resolves(entity, "OLD")])
    body = [TICK, _entry(entity, "delete", key_sql(entity, "OLD"), "NULL") + ";"]
    out.append(f"CREATE TRIGGER {TRIGGER_PREFIX}{t}_delete AFTER DELETE ON {t} WHEN {when}\nBEGIN\n  " + "\n  ".join(body) + "\nEND;")
    return out


def _columns(con: sqlite3.Connection | Connection, table: str) -> list[str]:
    if isinstance(con, sqlite3.Connection):
        return [row[1] for row in con.execute(f"PRAGMA table_info({table})")]
    return [row[1] for row in con.execute(text(f"PRAGMA table_info({table})"))]


def all_triggers_sql(con: sqlite3.Connection | Connection) -> list[str]:
    """Every change-log trigger for the schema `con` has now."""
    return [sql for e in ENTITIES for sql in triggers_sql(e, _columns(con, e.table), _text_columns(con, e.table))]


def _text_columns(con: sqlite3.Connection | Connection, table: str) -> frozenset[str]:
    rows = con.execute(f"PRAGMA table_info({table})") if isinstance(con, sqlite3.Connection) else con.execute(
        text(f"PRAGMA table_info({table})")
    )
    return frozenset(row[1] for row in rows if str(row[2]).upper() == "TEXT")


def render_migration(con: sqlite3.Connection) -> str:
    """Migration 0009 for a database at 0008: run `python -m app.sync.changelog` to print it."""
    parts = [
        "-- 0009: the change log (app/sync/changelog.py, docs/SYNC.md). GENERATED by `python -m app.sync.changelog`:",
        "-- edit the specification there, not this file.",
        "",
        "-- Lingo OS 0.9 had a cloud mode; it is gone, and so are its settings",
        "DELETE FROM app_settings WHERE key = 'hosting' OR key LIKE 'hosting.%';",
        "",
    ]
    for table in GID_TABLES:
        parts.append(f"ALTER TABLE {table} ADD COLUMN gid TEXT;")
        parts.append(f"CREATE UNIQUE INDEX ux_{table}_gid ON {table}(gid);")
    parts += ["", CLOCK_DDL, f"INSERT INTO {CLOCK_TABLE} (id) VALUES (1);", "", LOG_DDL, ""]
    for table in GID_TABLES:
        con.execute(f"ALTER TABLE {table} ADD COLUMN gid TEXT")
    parts += [sql + "\n" for sql in all_triggers_sql(con)]
    return "\n".join(parts)


CLOCK_DDL = f"""CREATE TABLE {CLOCK_TABLE} (
  id           INTEGER PRIMARY KEY CHECK (id = 1),
  device       TEXT NOT NULL DEFAULT '',
  millis       INTEGER NOT NULL DEFAULT 0,
  counter      INTEGER NOT NULL DEFAULT 0,
  capture      INTEGER NOT NULL DEFAULT 0,
  baseline_at  TEXT
);"""

LOG_DDL = f"""CREATE TABLE {LOG_TABLE} (
  seq         INTEGER PRIMARY KEY,
  hlc         TEXT NOT NULL UNIQUE,
  device_id   TEXT NOT NULL,
  entity      TEXT NOT NULL,
  entity_key  TEXT NOT NULL CHECK (json_valid(entity_key)),
  op          TEXT NOT NULL CHECK (op IN ('insert','update','delete')),
  data_json   TEXT CHECK (data_json IS NULL OR json_valid(data_json))
);
CREATE INDEX ix_change_log_entity ON {LOG_TABLE}(entity, entity_key);
CREATE INDEX ix_change_log_device ON {LOG_TABLE}(device_id, hlc);"""


# ---------------------------------------------------------------------------------------------------------------
# Running it
# ---------------------------------------------------------------------------------------------------------------


def start(conn: Connection, device_id: str) -> dict[str, Any]:
    """Name this device in the clock and switch recording on. The first time, record everything already there."""
    if "-" in device_id or not device_id:
        raise ValueError("device id must be non-empty and contain no '-'")
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET device = :d WHERE id = 1"), {"d": device_id})
    baseline_at = conn.execute(text(f"SELECT baseline_at FROM {CLOCK_TABLE} WHERE id = 1")).scalar()
    recorded = 0 if baseline_at else _baseline(conn)
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 1 WHERE id = 1"))
    return {"device": device_id, "baseline_rows": recorded, "moved": canonicalize(conn), "compacted": compact(conn),
            "caught_up": catch_up(conn)}


def catch_up(conn: Connection) -> int:
    """Entries for a table this device didn't know when they arrived (another device was updated first) were kept in
    the log without being applied. Once this version knows the table, its rows are made from them. Only for tables with
    no row yet: from then on every entry is applied as it arrives. Returns how many rows were made."""
    made = 0
    resolver = _Resolver(conn)
    for e in ENTITIES:
        if conn.execute(text(f"SELECT 1 FROM {e.table} LIMIT 1")).first():
            continue
        rows = conn.execute(
            text(
                f"SELECT l.hlc, l.entity_key, l.op, l.data_json FROM {LOG_TABLE} l JOIN (SELECT entity_key AS k, MAX(hlc) AS last "
                f"FROM {LOG_TABLE} WHERE entity = :e GROUP BY entity_key) n ON l.entity = :e AND l.entity_key = n.k "
                "AND l.hlc = n.last WHERE l.op <> 'delete' ORDER BY l.seq"
            ),
            {"e": e.table},
        ).all()
        if not rows:
            continue
        table = _Table(conn, e)
        before = made
        conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 0 WHERE id = 1"))
        try:
            for hlc, key, op, data in rows:
                item = {"hlc": hlc, "key": json.loads(key), "op": op, "data": json.loads(data) if data else None}
                try:
                    made += _settle(conn, table, item, key, resolver, whole=True) == "applied"
                except (ReplayError, KeyError, TypeError, ValueError):
                    continue  # it was noted when it arrived
        finally:
            conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 1 WHERE id = 1"))
        if made > before:
            _forget_errors(conn, e.table)
    return made


def _forget_errors(conn: Connection, table: str) -> None:
    """The changes to `table` noted as impossible to merge are in now."""
    noted = merge_errors(conn)
    left = [e for e in noted["recent"] if not re.match(rf"unknown entity or op '?{table}\b", str(e.get("error")))]
    if len(left) == len(noted["recent"]):
        return
    clear_merge_errors(conn)
    if left:
        _note_errors(conn, [{k: v for k, v in e.items() if k != "at"} for e in left])


# ---------------------------------------------------------------------------------------------------------------
# One row for the same thing found on two devices
# ---------------------------------------------------------------------------------------------------------------

ALIAS_TABLE = "sync_aliases"
MERGE_ERRORS = "sync.merge_errors"  # a setting of this device (DEVICE_SETTINGS): what a merge couldn't apply


def canonicalize(conn: Connection) -> int:
    """Move rows that carry another global id than their natural one (`Entity.natural`) to it: rows an older version
    made, or the same show followed on two devices before they met. Each joins the row already there (or is copied to
    its natural id), what points at it follows, and its old id is remembered (`sync_aliases`) for entries that still
    name it. The moves are recorded like any change, so every device ends up with the same one row. Returns how many
    rows moved; nothing happens in a database that isn't recording (one being rebuilt from a log holds the moves)."""
    device, was = conn.execute(text(f"SELECT device, capture FROM {CLOCK_TABLE} WHERE id = 1")).one()
    if not device:
        return 0
    moved = 0
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 1 WHERE id = 1"))
    try:
        for e in ENTITIES:
            if not e.natural:
                continue
            rows = conn.execute(
                text(
                    f"SELECT id, gid, {e.natural} FROM {e.table} "
                    f"WHERE gid IS NOT NULL AND {e.natural} IS NOT NULL AND gid <> {e.natural} ORDER BY id"
                )
            ).all()
            for row_id, gid, natural in rows:
                _move(conn, e, row_id, gid, natural, copy=True)
                conn.execute(text(f"DELETE FROM {e.table} WHERE id = :i"), {"i": row_id})
                moved += 1
    finally:
        conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = :c WHERE id = 1"), {"c": was})
    return moved


def _move(conn: Connection, e: Entity, row_id: int, gid: str, natural: str, *, copy: bool) -> bool:
    """Point what points at row `row_id` to the row named `natural` (made first as a copy of it when `copy` and there's
    none), and remember `gid` as an old name of that row. False when there was no row to move to. The caller deletes
    the old row."""
    target = conn.execute(text(f"SELECT id FROM {e.table} WHERE gid = :g"), {"g": natural}).scalar()
    if target is None:
        if not copy:
            return False
        names = ", ".join(c for c in _columns(conn, e.table) if c not in ("id", "gid"))
        target = conn.execute(
            text(f"INSERT INTO {e.table} ({names}, gid) SELECT {names}, :g FROM {e.table} WHERE id = :i"),
            {"g": natural, "i": row_id},
        ).lastrowid
    else:
        for column in e.keep_max:
            conn.execute(
                text(f"UPDATE {e.table} SET {column} = MAX({column}, (SELECT {column} FROM {e.table} WHERE id = :old)) WHERE id = :new"),
                {"old": row_id, "new": target},
            )
    for table, column in e.moves:
        conn.execute(text(f"UPDATE {table} SET {column} = :new WHERE {column} = :old"), {"new": target, "old": row_id})
    conn.execute(
        text(f"INSERT OR REPLACE INTO {ALIAS_TABLE} (entity, alias, gid) VALUES (:e, :a, :g)"), {"e": e.table, "a": gid, "g": natural}
    )
    conn.execute(text(f"UPDATE {ALIAS_TABLE} SET gid = :g WHERE entity = :e AND gid = :a"), {"e": e.table, "a": gid, "g": natural})
    return True


def _note_errors(conn: Connection, errors: list[dict[str, Any]]) -> None:
    """Keep what a merge couldn't apply where this device shows it (sync status, `lingo changes status`): the count
    since the list was last cleared, and the latest few."""
    from app.timeutil import to_iso, utc_now

    now = to_iso(utc_now())
    row = conn.execute(text("SELECT value_json FROM app_settings WHERE key = :k"), {"k": MERGE_ERRORS}).scalar()
    old = json.loads(row) if row else {}
    recent = ([{**e, "at": now} for e in errors] + list(old.get("recent") or []))[:20]
    value = {"count": int(old.get("count") or 0) + len(errors), "last_at": now, "recent": recent}
    conn.execute(
        text(
            "INSERT INTO app_settings (key, value_json, updated_at) VALUES (:k, :v, :t) "
            "ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at"
        ),
        {"k": MERGE_ERRORS, "v": _dumps(value), "t": now},
    )


def merge_errors(conn: Connection) -> dict[str, Any]:
    row = conn.execute(text("SELECT value_json FROM app_settings WHERE key = :k"), {"k": MERGE_ERRORS}).scalar()
    return json.loads(row) if row else {"count": 0, "last_at": None, "recent": []}


def clear_merge_errors(conn: Connection) -> None:
    conn.execute(text("DELETE FROM app_settings WHERE key = :k"), {"k": MERGE_ERRORS})


def _baseline(conn: Connection) -> int:
    """One `insert` entry per row that exists already, as if each had just been made. Runs once per database."""
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 0 WHERE id = 1"))
    for e in ENTITIES:
        if e.assign:
            conn.execute(text(f"UPDATE {e.table} SET {e.assign} = {e.assign_sql} WHERE {e.assign} IS NULL"))
    conn.execute(text(TICK))
    base, counter = conn.execute(text(f"SELECT millis, counter FROM {CLOCK_TABLE} WHERE id = 1")).one()
    offset = int(counter)
    total = 0
    for e in ENTITIES:
        cols = synced_columns(e, _columns(conn, e.table))
        where = " AND ".join(_only(e, "r")) or "1"
        n = f"({offset} + row_number() OVER (ORDER BY r.rowid))"
        inserted = conn.execute(
            text(
                f"INSERT INTO {LOG_TABLE} (hlc, device_id, entity, entity_key, op, data_json) "
                f"SELECT printf('%016d-%04d-%s', {int(base)} + {n} / 10000, {n} % 10000, c.device), c.device, "
                f"'{e.table}', {key_sql(e, 'r')}, 'insert', {_with_id(image_sql(e, cols, 'r'), _columns(conn, e.table), 'r')} "
                f"FROM {e.table} r JOIN {CLOCK_TABLE} c ON c.id = 1 WHERE {where} ORDER BY r.rowid"
            )
        ).rowcount
        offset += inserted
        total += inserted
    conn.execute(
        text(
            f"UPDATE {CLOCK_TABLE} SET millis = :m, counter = :c, "
            "baseline_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = 1"
        ),
        {"m": int(base) + offset // 10000, "c": offset % 10000},
    )
    return total


def entries(conn: Connection, *, after_seq: int = 0, limit: int | None = None) -> Iterator[dict[str, Any]]:
    """The log in the order it was written."""
    sql = f"SELECT seq, hlc, device_id, entity, entity_key, op, data_json FROM {LOG_TABLE} WHERE seq > :s ORDER BY seq"
    if limit:
        sql += f" LIMIT {int(limit)}"
    for seq, hlc, device, entity, key, op, data in conn.execute(text(sql), {"s": after_seq}):
        yield {
            "seq": seq, "hlc": hlc, "device": device, "entity": entity, "key": json.loads(key), "op": op,
            "data": json.loads(data) if data is not None else None,
        }


def summary(conn: Connection) -> dict[str, Any]:
    clock = conn.execute(text(f"SELECT device, millis, counter, capture, baseline_at FROM {CLOCK_TABLE} WHERE id = 1")).one()
    rows = conn.execute(
        text(f"SELECT entity, op, COUNT(*) FROM {LOG_TABLE} GROUP BY entity, op ORDER BY entity, op")
    ).all()
    by_entity: dict[str, dict[str, int]] = {}
    for entity, op, count in rows:
        by_entity.setdefault(entity, {})[op] = count
    total, last = conn.execute(text(f"SELECT COUNT(*), MAX(hlc) FROM {LOG_TABLE}")).one()
    return {
        "device": clock[0], "recording": bool(clock[3]), "baseline_at": clock[4], "entries": total, "last": last,
        "by_entity": by_entity, "devices": versions(conn), "merge_errors": merge_errors(conn),
    }


# ---------------------------------------------------------------------------------------------------------------
# Replaying entries onto a database (another device's, or an empty one)
# ---------------------------------------------------------------------------------------------------------------


class ReplayError(Exception):
    pass


class _Skip(Exception):
    """The row can't exist here: what it belongs to is gone (deleted on another device)."""


def _dumps(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


class _Resolver:
    """Turns global names back into this database's row ids."""

    def __init__(self, conn: Connection) -> None:
        self.conn = conn

    def local_id(self, target_name: str, value: Any, *, create: bool = True) -> int | None:
        if value is None:
            return None
        target = TARGETS[target_name]
        values = value if len(target.columns) > 1 else [value]
        if not isinstance(values, list) or len(values) != len(target.columns):
            raise ReplayError(f"bad reference to {target_name}: {value!r}")
        where = " AND ".join(f"{c} = :v{i}" for i, c in enumerate(target.columns))
        params = {f"v{i}": v for i, v in enumerate(values)}
        found = self.conn.execute(text(f"SELECT id FROM {target.table} WHERE {where}"), params).scalar()
        if found is None and target.columns == ("gid",):  # a row that moved to its natural id (canonicalize)
            found = self.conn.execute(
                text(f"SELECT t.id FROM {ALIAS_TABLE} a JOIN {target.table} t ON t.gid = a.gid WHERE a.entity = :e AND a.alias = :v"),
                {"e": target.table, "v": values[0]},
            ).scalar()
        if found is None and target_name == "lexeme" and create:
            from app.services.vocab import ensure_lexeme

            return ensure_lexeme(self.conn, values[0], values[1], values[2])
        return found


class _Table:
    """What replaying needs to know about one synced table here (its columns differ between app versions)."""

    def __init__(self, conn: Connection, entity: Entity) -> None:
        info = conn.execute(text(f"PRAGMA table_info({entity.table})")).all()
        self.entity = entity
        self.columns = synced_columns(entity, [r[1] for r in info])
        self.nullable = {r[1] for r in info if not r[3] and not r[5]}
        self.has_id = any(r[1] == "id" for r in info)
        self.by_field = {field_name(entity, c): c for c in self.columns}
        self.select = f"SELECT rowid, {image_sql(entity, self.columns, 'r')} FROM {entity.table} r"
        # rows this table's key points at: deleting one of them deletes this row too (a cascade isn't in the log)
        self.parents: list[tuple[int, str]] = []
        for i, column in enumerate(entity.key):
            target = TARGETS[entity.refs[column]] if column in entity.refs else None
            parent = BY_TABLE.get(target.table) if target else None
            if parent and target and parent.key == target.columns:
                self.parents.append((i, parent.table))


def _row_where(entity: Entity, key: list[Any], resolver: _Resolver) -> tuple[str, dict[str, Any]] | None:
    if not isinstance(key, list) or len(key) != len(entity.key):
        raise ReplayError(f"bad key for {entity.table}: {key!r}")
    parts, params = [], {}
    for i, (column, value) in enumerate(zip(entity.key, key)):
        if column in entity.refs:
            value = resolver.local_id(entity.refs[column], value, create=column in entity.refs and entity.refs[column] == "lexeme")
            if value is None:
                return None
        parts.append(f"r.{column} = :k{i}")
        params[f"k{i}"] = value
    return " AND ".join(parts), params


def _local_values(table: _Table, state: dict[str, Any], resolver: _Resolver) -> dict[str, Any]:
    entity = table.entity
    values: dict[str, Any] = {}
    for name, value in state.items():
        column = table.by_field.get(name)
        if column is None:
            continue  # a column this version doesn't have, or a merge note (+x, ^x)
        if column in entity.refs and value is not None:
            local = resolver.local_id(entity.refs[column], value)
            if local is None:
                if column in table.nullable:
                    value = None  # what it pointed at was deleted: the same as ON DELETE SET NULL there
                else:
                    raise _Skip(name)
            else:
                value = local
        elif isinstance(value, (dict, list)):
            value = _dumps(value)  # JSON from another writer: kept as its text
        values[column] = value
    return values


def _merge(entity: Entity, state: dict[str, Any] | None, op: str, data: dict[str, Any] | None) -> dict[str, Any] | None:
    """One step of folding a row's entries, oldest first. The same entries folded in the same order give the same row on
    every device, which is how two devices that made changes apart end up equal:

    * a later change to a field replaces an earlier one (the clock orders them);
    * when two devices created the same row (a word, the same video) apart, the first one's values stay: the second
      only made it with what it had then; changes made to it afterwards still apply;
    * counters add up: an update carries its change (`+lookups`), and two devices creating the same row add theirs;
    * a value that never goes back (reading progress) keeps the larger one, unless the change was made after seeing
      the value it replaces (`^progress` equals it): then it is a deliberate change, such as starting again.
    """
    if op == "delete":
        return None
    data = data or {}
    if state is None:
        if op != "insert":
            return None  # an update to a row that isn't there (deleted meanwhile)
        return {k: v for k, v in data.items() if k[:1] not in "+^"}  # '#id' stays: the first creation's number
    merged = dict(state)
    for name, value in data.items():
        if name[:1] in "+^":
            continue
        if name in entity.sums:
            delta = data.get(f"+{name}") if op == "update" else value
            if isinstance(delta, (int, float)) and isinstance(merged.get(name), (int, float)):
                merged[name] = merged[name] + delta
                continue
        if name in entity.maxes:
            seen = op == "update" and f"^{name}" in data and data[f"^{name}"] == merged.get(name)
            current = merged.get(name)
            if not seen and current is not None and (value is None or value < current):
                continue  # keep the larger value, and what goes with it
            merged[name] = value
            for companion in entity.maxes[name]:
                if companion in data or op == "insert":
                    merged[companion] = data.get(companion)
            continue
        if any(name in companions for companions in entity.maxes.values()):
            leader = next(lead for lead, companions in entity.maxes.items() if name in companions)
            if leader in data:
                continue  # set together with its leader above
        if op == "insert" and name in merged:
            continue  # created here already: the first one's value stays
        merged[name] = value
    return merged


def _history(conn: Connection, table: _Table, key_text: str, key: list[Any]) -> list[tuple[str, str, Any]]:
    """Every entry for one row, oldest first, with deletions of what its key points at counted as its own deletion."""
    rows = conn.execute(
        text(f"SELECT hlc, op, data_json FROM {LOG_TABLE} WHERE entity = :e AND entity_key = :k"),
        {"e": table.entity.table, "k": key_text},
    ).all()
    out = [(h, op, json.loads(d) if d else None) for h, op, d in rows]
    for i, parent in table.parents:
        parent_key = conn.execute(text("SELECT json(:k)"), {"k": _dumps([key[i]])}).scalar()
        out += [
            (h, "delete", None)
            for (h,) in conn.execute(
                text(f"SELECT hlc FROM {LOG_TABLE} WHERE entity = :e AND entity_key = :k AND op = 'delete'"),
                {"e": parent, "k": parent_key},
            )
        ]
    return sorted(out, key=lambda r: r[0])


def _newest(conn: Connection, table: _Table, key_text: str, key: list[Any], hlc: str) -> bool:
    """Nothing recorded here for this row (or for what it belongs to) is later than `hlc`."""
    if conn.execute(
        text(f"SELECT 1 FROM {LOG_TABLE} WHERE entity = :e AND entity_key = :k AND hlc > :h LIMIT 1"),
        {"e": table.entity.table, "k": key_text, "h": hlc},
    ).first():
        return False
    for i, parent in table.parents:
        parent_key = conn.execute(text("SELECT json(:k)"), {"k": _dumps([key[i]])}).scalar()
        if conn.execute(
            text(f"SELECT 1 FROM {LOG_TABLE} WHERE entity = :e AND entity_key = :k AND op = 'delete' AND hlc > :h LIMIT 1"),
            {"e": parent, "k": parent_key, "h": hlc},
        ).first():
            return False
    return True


def _settle(conn: Connection, table: _Table, item: dict[str, Any], key_text: str, resolver: _Resolver, whole: bool = False) -> str:
    """Make the row what folding its entries gives, after `item` joined them (`whole`: from all of them, whichever is
    last). Returns applied or skipped."""
    entity = table.entity
    located = _row_where(entity, item["key"], resolver)
    row = conn.execute(text(f"{table.select} WHERE {located[0]}"), located[1]).first() if located else None
    if not whole and _newest(conn, table, key_text, item["key"], item["hlc"]):
        # the usual case: it comes after everything here, so it applies on top of the row as it is
        state = _merge(entity, json.loads(row[1]) if row else None, item["op"], item["data"])
    else:
        state = None
        for _hlc, op, data in _history(conn, table, key_text, item["key"]):
            state = _merge(entity, state, op, data)
    if state is None:
        if row is None:
            return "skipped"
        _moved_away(conn, entity, row[0])
        conn.execute(text(f"DELETE FROM {entity.table} WHERE rowid = :r"), {"r": row[0]})
        return "applied"
    if located is None:
        return "skipped"  # what its key points at is gone
    try:
        values = _local_values(table, state, resolver)
    except _Skip:
        if row is not None:
            conn.execute(text(f"DELETE FROM {entity.table} WHERE rowid = :r"), {"r": row[0]})
        return "skipped"
    if row is None:
        for i, column in enumerate(entity.key):  # the key's own columns, resolved like the row lookup did
            values.setdefault(column, located[1][f"k{i}"])
        hint = state.get("#id")
        if table.has_id and isinstance(hint, int) and not conn.execute(
            text(f"SELECT 1 FROM {entity.table} WHERE id = :i"), {"i": hint}
        ).first():
            values["id"] = hint  # the same row number as where it was made, when it's free here
        names = list(values)
        try:
            conn.execute(
                text(f"INSERT INTO {entity.table} ({', '.join(names)}) VALUES ({', '.join(':' + n for n in names)})"), values
            )
        except IntegrityError as exc:
            if _imported_here(conn, entity, values):
                return "skipped"
            raise ReplayError(f"{entity.table}: {str(exc.orig)[:200]}") from exc
        return "applied"
    current = _local_values(table, json.loads(row[1]), resolver)
    changed = {c: v for c, v in values.items() if current.get(c) != v or type(current.get(c)) is not type(v)}
    if changed:
        sets = ", ".join(f"{c} = :{c}" for c in changed)
        try:
            conn.execute(text(f"UPDATE {entity.table} SET {sets} WHERE rowid = :__rowid"), {**changed, "__rowid": row[0]})
        except IntegrityError as exc:
            raise ReplayError(f"{entity.table}: {str(exc.orig)[:200]}") from exc
    return "applied"


def _imported_here(conn: Connection, entity: Entity, values: dict[str, Any]) -> bool:
    """A session of a history file that was imported on this device too, under the random name an older version gave it:
    it's here already, and counted once."""
    return entity.table == "activity_sessions" and values.get("tracking") == "import" and conn.execute(
        text("SELECT 1 FROM activity_sessions WHERE tracking = 'import' AND external_ref = :r"), {"r": values.get("external_ref")}
    ).first() is not None


def _moved_away(conn: Connection, entity: Entity, rowid: int) -> None:
    """A row about to be deleted that another device moved to its natural id: what points at it here (which that device
    may not have known about) follows it to the row it moved to, instead of losing it."""
    if not entity.natural:
        return
    found = conn.execute(text(f"SELECT gid, {entity.natural} FROM {entity.table} WHERE rowid = :r"), {"r": rowid}).first()
    if found and found[0] and found[1] and found[0] != found[1]:
        _move(conn, entity, rowid, found[0], found[1], copy=False)


def _advance_clock(conn: Connection, newest: str) -> None:
    """Hybrid clock receive: changes made here from now on are stamped after everything just received."""
    millis, counter, _device = newest.split("-", 2)
    conn.execute(
        text(
            f"UPDATE {CLOCK_TABLE} SET "
            "counter = CASE WHEN :m > millis THEN :c WHEN :m = millis THEN MAX(counter, :c) ELSE counter END, "
            "millis = MAX(millis, :m) WHERE id = 1"
        ),
        {"m": int(millis), "c": int(counter)},
    )


def receive(conn: Connection, items: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """Take entries from another device (as `entries()` gives them), in the order given, and merge them in.

    Each is kept in this log as it came (its own device and stamp), and its row becomes what folding all that row's
    entries gives (`_merge`), so it doesn't matter in which order devices swap them. An entry already here is skipped,
    so receiving twice changes nothing. Recording is paused meanwhile: merging records nothing of its own."""
    resolver = _Resolver(conn)
    tables: dict[str, _Table] = {}
    result: dict[str, Any] = {"applied": 0, "duplicates": 0, "skipped": 0, "errors": []}
    was = conn.execute(text(f"SELECT capture FROM {CLOCK_TABLE} WHERE id = 1")).scalar()
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 0 WHERE id = 1"))
    newest = ""
    try:
        for item in items:
            hlc = str(item["hlc"])
            if conn.execute(text(f"SELECT 1 FROM {LOG_TABLE} WHERE hlc = :h"), {"h": hlc}).first():
                result["duplicates"] += 1
                continue
            key_text = conn.execute(text("SELECT json(:k)"), {"k": _dumps(item["key"])}).scalar()
            # kept even when it can't be applied here (a newer app's table): the log stays complete for other devices
            conn.execute(
                text(
                    f"INSERT INTO {LOG_TABLE} (hlc, device_id, entity, entity_key, op, data_json) "
                    "VALUES (:h, :d, :e, :k, :op, :data)"
                ),
                {
                    "h": hlc, "d": item["device"], "e": item["entity"], "op": item["op"], "k": key_text,
                    "data": None if item.get("data") is None else _dumps(item["data"]),
                },
            )
            newest = max(newest, hlc)
            entity = BY_TABLE.get(item["entity"])
            if entity is None or item["op"] not in ("insert", "update", "delete"):
                result["errors"].append({"hlc": hlc, "error": f"unknown entity or op {item['entity']!r} {item['op']!r}"})
                continue
            table = tables.get(entity.table) or tables.setdefault(entity.table, _Table(conn, entity))
            try:
                result[_settle(conn, table, item, key_text, resolver)] += 1
            except (ReplayError, KeyError, TypeError, ValueError) as exc:
                result["errors"].append({"hlc": hlc, "error": str(exc)[:300]})
        if newest:
            _advance_clock(conn, newest)  # before the moves below, which this device records after what it received
        if result["errors"]:
            _note_errors(conn, result["errors"])
    finally:
        conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = :c WHERE id = 1"), {"c": was})
    if was:
        result["moved"] = canonicalize(conn)  # the same show that arrived from another device: one row again
    return result


replay = receive  # replaying a whole log onto an empty database is receiving it


# ---------------------------------------------------------------------------------------------------------------
# Swapping entries between devices
# ---------------------------------------------------------------------------------------------------------------


def versions(conn: Connection) -> dict[str, str]:
    """For every device this log has entries from, the latest one's stamp. A device's entries always arrive in the
    order it made them, so this says exactly what this log has."""
    return dict(conn.execute(text(f"SELECT device_id, MAX(hlc) FROM {LOG_TABLE} GROUP BY device_id")).all())


def missing(conn: Connection, have: dict[str, str], *, limit: int = 2000) -> tuple[list[dict[str, Any]], bool]:
    """The entries a device that has `have` (its `versions()`) lacks, in this log's order; and whether there are more.
    Sending them in order keeps every device's entries from one device in the order they were made."""
    rows = conn.execute(
        text(
            f"SELECT l.seq, l.hlc, l.device_id, l.entity, l.entity_key, l.op, l.data_json FROM {LOG_TABLE} l "
            "LEFT JOIN json_each(:have) h ON h.key = l.device_id "
            "WHERE h.value IS NULL OR l.hlc > h.value ORDER BY l.seq LIMIT :n"
        ),
        {"have": _dumps(have or {}), "n": int(limit) + 1},
    ).all()
    out = [
        {
            "hlc": hlc, "device": device, "entity": entity, "key": json.loads(key), "op": op,
            "data": json.loads(data) if data is not None else None,
        }
        for _seq, hlc, device, entity, key, op, data in rows[:limit]
    ]
    return out, len(rows) > limit


def count_missing(conn: Connection, have: dict[str, str]) -> int:
    """How many entries a device that has `have` lacks (for a sync's progress)."""
    return int(
        conn.execute(
            text(
                f"SELECT COUNT(*) FROM {LOG_TABLE} l LEFT JOIN json_each(:have) h ON h.key = l.device_id "
                "WHERE h.value IS NULL OR l.hlc > h.value"
            ),
            {"have": _dumps(have or {})},
        ).scalar()
        or 0
    )


def sync_pair(a: Connection, b: Connection, *, limit: int = 2000) -> dict[str, Any]:
    """Bring two databases' logs (and so their data) together, in both directions. `errors` lists the entries that
    couldn't be merged (each stays in the log)."""
    sent: dict[str, Any] = {"a_to_b": 0, "b_to_a": 0, "errors": []}
    for source, target, name in ((a, b, "a_to_b"), (b, a, "b_to_a")):
        while True:
            batch, more = missing(source, versions(target), limit=limit)
            if batch:
                sent["errors"] += receive(target, batch)["errors"]
                sent[name] += len(batch)
            if not more:
                break
    return sent


def compact(conn: Connection) -> int:
    """Forget what led up to a deletion: for a row whose last entry deletes it, keep only that entry.

    Always safe: any device that still lacks the forgotten entries gets the deletion, which is later than all of
    them, and a deletion of a row it never had changes nothing. Suggestions the discovery added and dropped are most
    of these."""
    return conn.execute(
        text(
            f"DELETE FROM {LOG_TABLE} WHERE seq IN ("
            f" SELECT l.seq FROM {LOG_TABLE} l JOIN ("
            f"  SELECT entity, entity_key, MAX(hlc) AS last FROM {LOG_TABLE} GROUP BY entity, entity_key"
            f" ) k ON k.entity = l.entity AND k.entity_key = l.entity_key"
            f" JOIN {LOG_TABLE} d ON d.hlc = k.last AND d.op = 'delete'"
            " WHERE l.hlc < k.last)"
        )
    ).rowcount



# ---------------------------------------------------------------------------------------------------------------
# Comparing two databases' data the way the log sees it
# ---------------------------------------------------------------------------------------------------------------


def snapshot(conn: Connection) -> dict[str, dict[str, Any]]:
    """Every synced row by its global key, references named globally: equal on two devices that are in sync."""
    out: dict[str, dict[str, Any]] = {}
    for e in ENTITIES:
        cols = synced_columns(e, _columns(conn, e.table))
        where = " AND ".join(_only(e, "r")) or "1"
        rows = conn.execute(text(f"SELECT {key_sql(e, 'r')}, {image_sql(e, cols, 'r')} FROM {e.table} r WHERE {where}"))
        out[e.table] = {key: json.loads(image) for key, image in rows}
    return out


def differences(a: dict[str, dict[str, Any]], b: dict[str, dict[str, Any]], limit: int = 20) -> list[dict[str, Any]]:
    found: list[dict[str, Any]] = []
    for table in a.keys() | b.keys():
        left, right = a.get(table, {}), b.get(table, {})
        for key in sorted(left.keys() | right.keys()):
            if left.get(key) != right.get(key):
                found.append({"entity": table, "key": key, "here": left.get(key), "replayed": right.get(key)})
                if len(found) >= limit:
                    return found
    return found


def verify(conn: Connection, scratch: Path) -> dict[str, Any]:
    """Replay this database's whole log onto an empty database in `scratch` and compare: they must be identical."""
    from app.db import migrate
    from app.db.engine import make_engine

    target_path = scratch / "replay.db"
    if target_path.exists():
        raise ValueError(f"{target_path} exists already")
    migrate.apply_migrations(target_path, "main")
    target = make_engine(target_path)
    try:
        with target.begin() as other:
            result = receive(other, entries(conn))
            mismatches = differences(snapshot(conn), snapshot(other))
    finally:
        target.dispose()
    return {
        "entries": result["applied"] + result["skipped"], "errors": result["errors"][:20],
        "identical": not mismatches and not result["errors"], "differences": mismatches,
    }


if __name__ == "__main__":  # print migration 0009 for the schema before it
    import sys

    from app.db import migrate as _migrate

    with sqlite3.connect(":memory:") as _con:
        for _path in _migrate.available("main"):
            if _path.stem < "0009":
                _con.executescript(_path.read_text(encoding="utf-8"))
        sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[union-attr]
        sys.stdout.write(render_migration(_con))
