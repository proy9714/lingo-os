-- 0013: your suggestion history (services/history.py): what each suggested card offered when it was on screen, so the
-- ranking learns from what you saw then. Synced: the triggers are the ones app/sync/changelog.py makes for the table.
CREATE TABLE suggestion_log (
  id               INTEGER PRIMARY KEY,
  language_code    TEXT NOT NULL REFERENCES languages(code),
  content_item_id  INTEGER NOT NULL REFERENCES content_items(id) ON DELETE CASCADE,
  shown_at         TEXT NOT NULL,
  surface          TEXT NOT NULL DEFAULT '',         -- where: 'today', 'watch', 'listen', 'read', 'related'
  place            INTEGER,                          -- how far down the list, 0 first
  offered_json     TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(offered_json)), -- what the ranking knew of it then
  client_uuid      TEXT UNIQUE                       -- global id, the same on every device
);
CREATE INDEX ix_suggestion_log_lang ON suggestion_log(language_code, shown_at);
CREATE INDEX ix_suggestion_log_item ON suggestion_log(content_item_id, shown_at);

CREATE TRIGGER cl_suggestion_log_insert AFTER INSERT ON suggestion_log WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1
BEGIN
  UPDATE suggestion_log SET client_uuid = lower(hex(randomblob(16))) WHERE rowid = NEW.rowid AND client_uuid IS NULL;
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'suggestion_log', json_array(r.client_uuid), 'insert', json_object('language_code', r.language_code, 'content_item', (SELECT gid FROM content_items WHERE id = r.content_item_id), 'shown_at', r.shown_at, 'surface', r.surface, 'place', r.place, 'offered_json', r.offered_json, 'client_uuid', r.client_uuid, '#id', r.id) FROM sync_clock c JOIN suggestion_log r ON r.rowid = NEW.rowid WHERE c.id = 1;
END;

CREATE TRIGGER cl_suggestion_log_update AFTER UPDATE ON suggestion_log WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1 AND OLD.client_uuid IS NOT NULL AND NEW.client_uuid IS OLD.client_uuid AND (NEW.language_code IS NOT OLD.language_code OR NEW.content_item_id IS NOT OLD.content_item_id OR NEW.shown_at IS NOT OLD.shown_at OR NEW.surface IS NOT OLD.surface OR NEW.place IS NOT OLD.place OR NEW.offered_json IS NOT OLD.offered_json OR NEW.client_uuid IS NOT OLD.client_uuid)
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'suggestion_log', json_array(NEW.client_uuid), 'update', json_remove(json_object('language_code', (NEW.language_code || ''), 'content_item', (SELECT gid FROM content_items WHERE id = NEW.content_item_id), 'shown_at', (NEW.shown_at || ''), 'surface', (NEW.surface || ''), 'place', NEW.place, 'offered_json', (NEW.offered_json || ''), 'client_uuid', (NEW.client_uuid || '')), CASE WHEN NEW.language_code IS OLD.language_code THEN '$."language_code"' ELSE '$.__' END, CASE WHEN NEW.content_item_id IS OLD.content_item_id THEN '$."content_item"' ELSE '$.__' END, CASE WHEN NEW.shown_at IS OLD.shown_at THEN '$."shown_at"' ELSE '$.__' END, CASE WHEN NEW.surface IS OLD.surface THEN '$."surface"' ELSE '$.__' END, CASE WHEN NEW.place IS OLD.place THEN '$."place"' ELSE '$.__' END, CASE WHEN NEW.offered_json IS OLD.offered_json THEN '$."offered_json"' ELSE '$.__' END, CASE WHEN NEW.client_uuid IS OLD.client_uuid THEN '$."client_uuid"' ELSE '$.__' END) FROM sync_clock c WHERE c.id = 1;
END;

CREATE TRIGGER cl_suggestion_log_rekey AFTER UPDATE ON suggestion_log WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1 AND OLD.client_uuid IS NOT NULL AND NOT (NEW.client_uuid IS OLD.client_uuid)
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1 AND (1);
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'suggestion_log', json_array(OLD.client_uuid), 'delete', NULL FROM sync_clock c WHERE c.id = 1 AND (1);
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1 AND (1);
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'suggestion_log', json_array(NEW.client_uuid), 'insert', json_object('language_code', (NEW.language_code || ''), 'content_item', (SELECT gid FROM content_items WHERE id = NEW.content_item_id), 'shown_at', (NEW.shown_at || ''), 'surface', (NEW.surface || ''), 'place', NEW.place, 'offered_json', (NEW.offered_json || ''), 'client_uuid', (NEW.client_uuid || '')) FROM sync_clock c WHERE c.id = 1 AND (1);
END;

CREATE TRIGGER cl_suggestion_log_delete AFTER DELETE ON suggestion_log WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'suggestion_log', json_array(OLD.client_uuid), 'delete', NULL FROM sync_clock c WHERE c.id = 1;
END;
