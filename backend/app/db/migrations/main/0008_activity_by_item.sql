-- Every list, card and score asks which sessions belong to an item; without this each one read the whole table.
CREATE INDEX IF NOT EXISTS ix_activity_item ON activity_sessions(content_item_id, is_baseline, started_at, active_seconds);
