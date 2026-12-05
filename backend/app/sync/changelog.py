"""The change log: every change to your own data, recorded by the database itself (docs/SYNC.md).

Each device keeps a full copy of your data and records, in `change_log`, every row of it that it inserts, updates
or deletes. Another device that receives those entries and replays them ends up with the same data, without either
one acting as a server.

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
import sqlite3
from collections.abc import Iterable, Iterator
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from sqlalchemy import Connection, text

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


# Settings that describe this machine or its own background work, not you.
DEVICE_SETTINGS = (
    "sync.*", "hosting", "hosting.*", "whisper.*", "tts.*", "ai.*", "discover.*", "youtube.*", "feed_stats.*",
    "ci_wiki.*", "catalog.*", "daily.*",
)
_SETTING_FILTER = "NOT (" + " OR ".join(f"X.key GLOB '{pattern}'" for pattern in DEVICE_SETTINGS) + ")"

# In dependency order: a row comes after the rows it points at.
ENTITIES: tuple[Entity, ...] = (
    Entity("languages", ("code",)),
    Entity("app_settings", ("key",), only=_SETTING_FILTER),
    Entity("content_sources", ("kind", "target"), local=("last_fetched_at", "last_status")),
    Entity("collections", ("gid",), assign="gid"),
    Entity(
        "content_items", ("gid",), assign="gid", local=("progress_hlc",),
        refs={"collection_id": "collection", "source_id": "content_source"},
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
        refs={"content_item_id": "content_item"},
    ),
    Entity("user_words", ("lexeme_id",), refs={"lexeme_id": "lexeme"}, local=("updated_hlc",)),
    Entity(
        "word_contexts", ("client_uuid",), assign="client_uuid",
        refs={"lexeme_id": "lexeme", "content_item_id": "content_item"},
    ),
    Entity(
        "word_events", ("client_uuid",), assign="client_uuid",
        refs={"lexeme_id": "lexeme", "content_item_id": "content_item", "activity_session_id": "activity_session"},
    ),
    Entity("annotations", ("client_uuid",), assign="client_uuid", refs={"content_item_id": "content_item"}),
    Entity("item_impressions", ("content_item_id",), refs={"content_item_id": "content_item"}),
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
    Entity("shadow_clips", ("gid",), assign="gid", local=("cue_id",), refs={"content_item_id": "content_item"}),
    Entity("shadow_attempts", ("client_uuid",), assign="client_uuid", refs={"clip_id": "shadow_clip"}),
)
BY_TABLE = {e.table: e for e in ENTITIES}

# Every other table of lingo.db, and why it isn't in the log. A new table must be added to one list or the other
# (test_changelog.py checks).
NOT_SYNCED: dict[str, str] = {
    "lexemes": "a word's identity: recreated from its key (language, lemma, reading)",
    "transcripts": "content body: travels as files",
    "transcript_cues": "content body: travels as files",
    "content_chunks": "content body: travels as files",
    "content_fts": "search index over content_chunks",
    "manga_pages": "content body: travels as files",
    "manga_text_blocks": "content body: travels as files",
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


def triggers_sql(entity: Entity, all_columns: list[str], text_columns: frozenset[str] = frozenset()) -> list[str]:
    """CREATE TRIGGER statements recording inserts, updates and deletes of one synced table."""
    t = entity.table
    cols = synced_columns(entity, all_columns)
    out: list[str] = []

    # Insert: give the row its global id if it came without one, then record the whole row as it now is.
    body = []
    if entity.assign:
        body.append(f"UPDATE {t} SET {entity.assign} = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid AND {entity.assign} IS NULL;")
    body.append(TICK)
    body.append(_entry(entity, "insert", key_sql(entity, "r"), image_sql(entity, cols, "r"), f" JOIN {t} r ON r.rowid = NEW.rowid") + ";")
    when = " AND ".join([CAPTURING, *_only(entity, "NEW")])
    out.append(f"CREATE TRIGGER {TRIGGER_PREFIX}{t}_insert AFTER INSERT ON {t} WHEN {when}\nBEGIN\n  " + "\n  ".join(body) + "\nEND;")

    # Update, key unchanged: record only the columns that changed.
    same_key = " AND ".join(f"NEW.{c} IS OLD.{c}" for c in entity.key)
    changed = " OR ".join(f"NEW.{c} IS NOT OLD.{c}" for c in cols)
    removals = ", ".join(f"CASE WHEN NEW.{c} IS OLD.{c} THEN '$.{field_name(entity, c)}' ELSE '$.__' END" for c in cols)
    diff = f"json_remove({image_sql(entity, cols, 'NEW', text_columns)}, {removals})"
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
    return {"device": device_id, "baseline_rows": recorded}


def _baseline(conn: Connection) -> int:
    """One `insert` entry per row that exists already, as if each had just been made. Runs once per database."""
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 0 WHERE id = 1"))
    for e in ENTITIES:
        if e.assign:
            conn.execute(text(f"UPDATE {e.table} SET {e.assign} = lower(hex(randomblob(16))) WHERE {e.assign} IS NULL"))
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
                f"'{e.table}', {key_sql(e, 'r')}, 'insert', {image_sql(e, cols, 'r')} "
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
        "by_entity": by_entity,
    }


# ---------------------------------------------------------------------------------------------------------------
# Replaying entries onto a database (another device's, or an empty one)
# ---------------------------------------------------------------------------------------------------------------


class ReplayError(Exception):
    pass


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
        if found is None and target_name == "lexeme" and create:
            from app.services.vocab import ensure_lexeme

            return ensure_lexeme(self.conn, values[0], values[1], values[2])
        return found


def _row_where(entity: Entity, key: list[Any], resolver: _Resolver) -> tuple[str, dict[str, Any]] | None:
    if not isinstance(key, list) or len(key) != len(entity.key):
        raise ReplayError(f"bad key for {entity.table}: {key!r}")
    parts, params = [], {}
    for i, (column, value) in enumerate(zip(entity.key, key)):
        if column in entity.refs:
            value = resolver.local_id(entity.refs[column], value, create=False)
            if value is None:
                return None
        parts.append(f"{column} = :k{i}")
        params[f"k{i}"] = value
    return " AND ".join(parts), params


def _local_values(entity: Entity, data: dict[str, Any], columns: list[str], resolver: _Resolver) -> dict[str, Any]:
    by_field = {field_name(entity, c): c for c in columns}
    values: dict[str, Any] = {}
    for name, value in data.items():
        column = by_field.get(name)
        if column is None:
            continue  # a column this version doesn't have
        if column in entity.refs and value is not None:
            local = resolver.local_id(entity.refs[column], value)
            if local is None:
                raise ReplayError(f"{entity.table}.{name} points at a missing {entity.refs[column]}")
            value = local
        elif isinstance(value, (dict, list)):
            value = json.dumps(value, ensure_ascii=False, separators=(",", ":"))  # JSON from another writer: kept as its text
        values[column] = value
    return values


def replay(conn: Connection, items: Iterable[dict[str, Any]], *, record: bool = True) -> dict[str, Any]:
    """Apply entries (as `entries()` gives them) to this database, in the order given.

    An entry already here (same clock stamp) is skipped, so replaying twice changes nothing. Recording is paused
    while it runs: with `record`, each entry is kept as it came (its own device and stamp) instead."""
    resolver = _Resolver(conn)
    cache: dict[str, list[str]] = {}
    result: dict[str, Any] = {"applied": 0, "duplicates": 0, "skipped": 0, "errors": []}
    was = conn.execute(text(f"SELECT capture FROM {CLOCK_TABLE} WHERE id = 1")).scalar()
    conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = 0 WHERE id = 1"))
    try:
        for item in items:
            hlc = item["hlc"]
            if conn.execute(text(f"SELECT 1 FROM {LOG_TABLE} WHERE hlc = :h"), {"h": hlc}).first():
                result["duplicates"] += 1
                continue
            entity = BY_TABLE.get(item["entity"])
            if entity is None:
                result["errors"].append({"hlc": hlc, "error": f"unknown entity {item['entity']!r}"})
                continue
            columns = cache.setdefault(entity.table, synced_columns(entity, _columns(conn, entity.table)))
            try:
                outcome = _apply(conn, entity, columns, item, resolver)
            except (ReplayError, KeyError, TypeError) as exc:
                result["errors"].append({"hlc": hlc, "error": str(exc)[:300]})
                continue
            result[outcome] += 1
            if record:
                conn.execute(
                    text(
                        f"INSERT INTO {LOG_TABLE} (hlc, device_id, entity, entity_key, op, data_json) "
                        "VALUES (:h, :d, :e, :k, :op, :data)"
                    ),
                    {
                        "h": hlc, "d": item["device"], "e": entity.table, "op": item["op"],
                        "k": json.dumps(item["key"], ensure_ascii=False, separators=(",", ":")),
                        "data": None if item["data"] is None else json.dumps(item["data"], ensure_ascii=False, separators=(",", ":")),
                    },
                )
    finally:
        conn.execute(text(f"UPDATE {CLOCK_TABLE} SET capture = :c WHERE id = 1"), {"c": was})
    return result


def _apply(conn: Connection, entity: Entity, columns: list[str], item: dict[str, Any], resolver: _Resolver) -> str:
    op, data = item["op"], item["data"] or {}
    located = _row_where(entity, item["key"], resolver)
    if op == "delete":
        if located is None:
            return "skipped"
        where, params = located
        conn.execute(text(f"DELETE FROM {entity.table} WHERE {where}"), params)
        return "applied"
    if op not in ("insert", "update"):
        raise ReplayError(f"unknown op {op!r}")
    if located is None and op == "update":
        return "skipped"
    if located is None:  # the key points at a row (a word) this database doesn't have yet: insert creates it
        row_id = None
    else:
        where, params = located
        row_id = conn.execute(text(f"SELECT rowid FROM {entity.table} WHERE {where}"), params).scalar()
    values = _local_values(entity, data, columns, resolver)
    if row_id is None and op == "update":
        return "skipped"
    if row_id is None:
        names = list(values)
        conn.execute(
            text(f"INSERT INTO {entity.table} ({', '.join(names)}) VALUES ({', '.join(':' + n for n in names)})"),
            values,
        )
    elif values:
        sets = ", ".join(f"{c} = :{c}" for c in values)
        conn.execute(text(f"UPDATE {entity.table} SET {sets} WHERE rowid = :__rowid"), {**values, "__rowid": row_id})
    return "applied"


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
            result = replay(other, entries(conn), record=False)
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
