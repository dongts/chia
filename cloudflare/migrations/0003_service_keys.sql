-- Keys that let a shared bot account call the API, each locked to one group.
CREATE TABLE service_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,     -- sha256 hex of the full key
  key_prefix TEXT NOT NULL,          -- first 12 chars, for display
  user_id TEXT NOT NULL REFERENCES users(id),
  group_id TEXT NOT NULL REFERENCES groups(id),
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);
