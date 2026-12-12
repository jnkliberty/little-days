CREATE TABLE IF NOT EXISTS local_accounts (
  user_id INTEGER PRIMARY KEY CHECK (user_id > 0),
  username TEXT NOT NULL UNIQUE
);
CREATE TABLE IF NOT EXISTS local_records (
  resource TEXT NOT NULL,
  id INTEGER NOT NULL,
  child INTEGER NOT NULL,
  occurred_at TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body)),
  PRIMARY KEY (resource, id)
);
CREATE INDEX IF NOT EXISTS local_chronology ON local_records(resource, child, occurred_at, id);
CREATE TABLE IF NOT EXISTS local_media (
  resource TEXT NOT NULL,
  id INTEGER NOT NULL,
  mime TEXT NOT NULL,
  digest TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (resource, id),
  FOREIGN KEY (resource, id) REFERENCES local_records(resource, id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS local_sequences (
  resource TEXT PRIMARY KEY,
  last_id INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_stops (
  timer_id INTEGER PRIMARY KEY,
  operation_id TEXT NOT NULL UNIQUE,
  user_id INTEGER NOT NULL,
  deadline INTEGER,
  event_json TEXT NOT NULL,
  next_side TEXT,
  pause INTEGER NOT NULL,
  kind TEXT NOT NULL
);
