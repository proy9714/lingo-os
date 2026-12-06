-- 0011: which copy of your data a paired phone holds (its own change-log device id, docs/SYNC.md). A phone that pairs
-- again, or with a new code, keeps its copy: the older pairings of that copy are retired instead of staying listed.
ALTER TABLE devices ADD COLUMN copy_id TEXT;
