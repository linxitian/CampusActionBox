-- Optional constraints and event metadata. Version 1 databases are upgraded in place.
PRAGMA foreign_keys=ON;
BEGIN IMMEDIATE;
ALTER TABLE items ADD COLUMN earliest_start_at INTEGER;
ALTER TABLE items ADD COLUMN execution_windows_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE items ADD COLUMN reminder_minutes INTEGER CHECK(reminder_minutes BETWEEN -1 AND 43200);
ALTER TABLE items ADD COLUMN importance INTEGER NOT NULL DEFAULT 50 CHECK(importance BETWEEN 0 AND 100);
ALTER TABLE task_steps ADD COLUMN earliest_start_at INTEGER;
ALTER TABLE task_steps ADD COLUMN execution_windows_json TEXT NOT NULL DEFAULT '[]';
ALTER TABLE completion_events ADD COLUMN actual_minutes INTEGER CHECK(actual_minutes>0);
ALTER TABLE reminders ADD COLUMN read_at INTEGER;
ALTER TABLE reminders ADD COLUMN payload_json TEXT NOT NULL DEFAULT '{}';
CREATE INDEX idx_drafts_state ON import_drafts(status,updated_at);
CREATE INDEX idx_changes_revision ON change_logs(data_revision);
UPDATE app_metadata SET value='2' WHERE key='schema_version';
PRAGMA user_version=2;
COMMIT;
