-- A fixed appointment completed mid-session may be shortened on the timeline.
-- Keep its former end with the event so reopening it also works after backup restore.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
ALTER TABLE completion_events ADD COLUMN original_end_at INTEGER;
UPDATE app_metadata SET value='3' WHERE key='schema_version';
PRAGMA user_version=3;
COMMIT;
