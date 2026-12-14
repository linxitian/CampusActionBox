-- Optional facts belong to an item until an actual date and both clocks are known.
-- Concrete occurrences still use the normal period, course and block foreign keys.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
ALTER TABLE items ADD COLUMN pending_courses_json TEXT;
ALTER TABLE items ADD COLUMN pending_time_json TEXT;
UPDATE app_metadata SET value='4' WHERE key='schema_version';
PRAGMA user_version=4;
COMMIT;
