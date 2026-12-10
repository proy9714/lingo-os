-- 0012: the Level Lab test, version 3 (docs/LEVEL_LAB.md): two new kinds of question, a typed meaning and a
-- translated sentence. SQLite can't change a CHECK in place, so the table is built again with the same rows, indexes
-- and change-log triggers (0009). Nothing is logged while it is copied: the rows are the same rows.
CREATE TEMP TABLE _capture AS SELECT capture FROM sync_clock WHERE id = 1;
UPDATE sync_clock SET capture = 0 WHERE id = 1;

CREATE TABLE assessment_items_new (
  id               INTEGER PRIMARY KEY,
  assessment_id    INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  seq              INTEGER NOT NULL,
  item_type        TEXT NOT NULL CHECK (item_type IN
                   ('yes_no','pseudo_word','meaning_choice','reading_input','dictation',
                    'c_gap','comprehension_choice','imitation','grammar_choice',
                    'meaning_typed','sentence_translation')),
  lexeme_id        INTEGER REFERENCES lexemes(id) ON DELETE SET NULL,
  difficulty       REAL,                                 -- IRT b-parameter (rank, speed, length ...)
  prompt_json      TEXT NOT NULL CHECK (json_valid(prompt_json)),
  response         TEXT,
  score            REAL,                                 -- 0..1, partial credit allowed
  response_ms      INTEGER,
  theta_after      REAL,
  UNIQUE (assessment_id, seq)
);
INSERT INTO assessment_items_new (id, assessment_id, seq, item_type, lexeme_id, difficulty, prompt_json, response, score, response_ms, theta_after) SELECT id, assessment_id, seq, item_type, lexeme_id, difficulty, prompt_json, response, score, response_ms, theta_after FROM assessment_items;
DROP TABLE assessment_items;
ALTER TABLE assessment_items_new RENAME TO assessment_items;


CREATE TRIGGER cl_assessment_items_insert AFTER INSERT ON assessment_items WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'assessment_items', json_array((SELECT client_uuid FROM assessments WHERE id = r.assessment_id), r.seq), 'insert', json_object('assessment', (SELECT client_uuid FROM assessments WHERE id = r.assessment_id), 'seq', r.seq, 'item_type', r.item_type, 'lexeme', json((SELECT json_array(language_code, lemma, reading) FROM lexemes WHERE id = r.lexeme_id)), 'difficulty', r.difficulty, 'prompt_json', r.prompt_json, 'response', r.response, 'score', r.score, 'response_ms', r.response_ms, 'theta_after', r.theta_after, '#id', r.id) FROM sync_clock c JOIN assessment_items r ON r.rowid = NEW.rowid WHERE c.id = 1;
END;

CREATE TRIGGER cl_assessment_items_update AFTER UPDATE ON assessment_items WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1 AND NEW.assessment_id IS OLD.assessment_id AND NEW.seq IS OLD.seq AND (NEW.assessment_id IS NOT OLD.assessment_id OR NEW.seq IS NOT OLD.seq OR NEW.item_type IS NOT OLD.item_type OR NEW.lexeme_id IS NOT OLD.lexeme_id OR NEW.difficulty IS NOT OLD.difficulty OR NEW.prompt_json IS NOT OLD.prompt_json OR NEW.response IS NOT OLD.response OR NEW.score IS NOT OLD.score OR NEW.response_ms IS NOT OLD.response_ms OR NEW.theta_after IS NOT OLD.theta_after)
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'assessment_items', json_array((SELECT client_uuid FROM assessments WHERE id = NEW.assessment_id), NEW.seq), 'update', json_remove(json_object('assessment', (SELECT client_uuid FROM assessments WHERE id = NEW.assessment_id), 'seq', NEW.seq, 'item_type', (NEW.item_type || ''), 'lexeme', json((SELECT json_array(language_code, lemma, reading) FROM lexemes WHERE id = NEW.lexeme_id)), 'difficulty', NEW.difficulty, 'prompt_json', (NEW.prompt_json || ''), 'response', (NEW.response || ''), 'score', NEW.score, 'response_ms', NEW.response_ms, 'theta_after', NEW.theta_after), CASE WHEN NEW.assessment_id IS OLD.assessment_id THEN '$."assessment"' ELSE '$.__' END, CASE WHEN NEW.seq IS OLD.seq THEN '$."seq"' ELSE '$.__' END, CASE WHEN NEW.item_type IS OLD.item_type THEN '$."item_type"' ELSE '$.__' END, CASE WHEN NEW.lexeme_id IS OLD.lexeme_id THEN '$."lexeme"' ELSE '$.__' END, CASE WHEN NEW.difficulty IS OLD.difficulty THEN '$."difficulty"' ELSE '$.__' END, CASE WHEN NEW.prompt_json IS OLD.prompt_json THEN '$."prompt_json"' ELSE '$.__' END, CASE WHEN NEW.response IS OLD.response THEN '$."response"' ELSE '$.__' END, CASE WHEN NEW.score IS OLD.score THEN '$."score"' ELSE '$.__' END, CASE WHEN NEW.response_ms IS OLD.response_ms THEN '$."response_ms"' ELSE '$.__' END, CASE WHEN NEW.theta_after IS OLD.theta_after THEN '$."theta_after"' ELSE '$.__' END) FROM sync_clock c WHERE c.id = 1;
END;

CREATE TRIGGER cl_assessment_items_rekey AFTER UPDATE ON assessment_items WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1 AND NOT (NEW.assessment_id IS OLD.assessment_id AND NEW.seq IS OLD.seq)
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1 AND (EXISTS (SELECT 1 FROM assessments WHERE id = OLD.assessment_id));
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'assessment_items', json_array((SELECT client_uuid FROM assessments WHERE id = OLD.assessment_id), OLD.seq), 'delete', NULL FROM sync_clock c WHERE c.id = 1 AND (EXISTS (SELECT 1 FROM assessments WHERE id = OLD.assessment_id));
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1 AND (1);
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'assessment_items', json_array((SELECT client_uuid FROM assessments WHERE id = NEW.assessment_id), NEW.seq), 'insert', json_object('assessment', (SELECT client_uuid FROM assessments WHERE id = NEW.assessment_id), 'seq', NEW.seq, 'item_type', (NEW.item_type || ''), 'lexeme', json((SELECT json_array(language_code, lemma, reading) FROM lexemes WHERE id = NEW.lexeme_id)), 'difficulty', NEW.difficulty, 'prompt_json', (NEW.prompt_json || ''), 'response', (NEW.response || ''), 'score', NEW.score, 'response_ms', NEW.response_ms, 'theta_after', NEW.theta_after) FROM sync_clock c WHERE c.id = 1 AND (1);
END;

CREATE TRIGGER cl_assessment_items_delete AFTER DELETE ON assessment_items WHEN (SELECT capture FROM sync_clock WHERE id = 1) = 1 AND EXISTS (SELECT 1 FROM assessments WHERE id = OLD.assessment_id)
BEGIN
  UPDATE sync_clock SET millis = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) WHEN counter >= 9999 THEN millis + 1 ELSE millis END, counter = CASE WHEN CAST((julianday('now') - 2440587.5) * 86400000.0 AS INTEGER) > millis THEN 0 WHEN counter >= 9999 THEN 0 ELSE counter + 1 END WHERE id = 1;
  INSERT INTO change_log (hlc, device_id, entity, entity_key, op, data_json) SELECT printf('%016d-%04d-%s', c.millis, c.counter, c.device), c.device, 'assessment_items', json_array((SELECT client_uuid FROM assessments WHERE id = OLD.assessment_id), OLD.seq), 'delete', NULL FROM sync_clock c WHERE c.id = 1;
END;

UPDATE sync_clock SET capture = (SELECT capture FROM _capture) WHERE id = 1 AND EXISTS (SELECT 1 FROM _capture);
DROP TABLE _capture;
