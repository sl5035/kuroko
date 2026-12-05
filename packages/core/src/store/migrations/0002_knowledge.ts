export const SQL = `
CREATE TABLE source_account (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  label TEXT NOT NULL,
  config_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('connected', 'paused', 'error', 'disconnected')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE sync_stream (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  stream TEXT NOT NULL,
  cursor_json TEXT,
  window_end TEXT,
  last_ok_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, stream)
) STRICT;

CREATE TABLE sync_failure (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  stream TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  object_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  next_at TEXT,
  PRIMARY KEY (account_id, stream, source, kind, object_id)
) STRICT;

CREATE TABLE source_event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES source_account(id),
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  object_id TEXT NOT NULL,
  source_version TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'tombstone', 'absent')),
  via TEXT NOT NULL CHECK (via IN ('push', 'poll', 'backfill', 'reconcile')),
  occurred_at TEXT NOT NULL,
  received_at TEXT NOT NULL,
  actor_ref TEXT,
  content_hash TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'dm')),
  payload_json TEXT
) STRICT;

CREATE INDEX source_event_object ON source_event(account_id, source, object_id, occurred_at, source_version);

CREATE TRIGGER source_event_update_only_erases
BEFORE UPDATE ON source_event
WHEN NOT (
  NEW.payload_json IS NULL
  AND NEW.seq = OLD.seq AND NEW.event_id = OLD.event_id AND NEW.account_id = OLD.account_id
  AND NEW.source = OLD.source AND NEW.kind = OLD.kind AND NEW.object_id = OLD.object_id
  AND NEW.source_version = OLD.source_version AND NEW.op = OLD.op AND NEW.via = OLD.via
  AND NEW.occurred_at = OLD.occurred_at AND NEW.received_at = OLD.received_at
  AND NEW.actor_ref IS OLD.actor_ref AND NEW.content_hash = OLD.content_hash AND NEW.visibility = OLD.visibility
)
BEGIN
  SELECT RAISE(ABORT, 'source_event is append-only: an update may only erase a payload');
END;

CREATE TRIGGER source_event_delete_only_when_disconnected
BEFORE DELETE ON source_event
WHEN (SELECT status FROM source_account WHERE id = OLD.account_id) IS NOT 'disconnected'
BEGIN
  SELECT RAISE(ABORT, 'source_event is append-only: rows are removed only with a disconnected account');
END;

CREATE TABLE object_head (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  latest_seq INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'tombstone', 'absent')),
  occurred_at TEXT NOT NULL,
  source_version TEXT NOT NULL,
  created_at TEXT,
  parent_id TEXT,
  container_id TEXT,
  key TEXT,
  PRIMARY KEY (account_id, source, object_id)
) STRICT;

CREATE INDEX object_head_parent ON object_head(account_id, source, parent_id);
CREATE INDEX object_head_container ON object_head(account_id, source, container_id, kind, created_at);
CREATE INDEX object_head_key ON object_head(key) WHERE key IS NOT NULL;

CREATE TABLE chunk (
  rowid INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  unit_kind TEXT NOT NULL,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  spans_json TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  meta_hash TEXT NOT NULL,
  url TEXT,
  ts TEXT NOT NULL,
  visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private', 'dm')),
  derivation_id TEXT NOT NULL,
  UNIQUE (account_id, source, unit_key, ordinal)
) STRICT;

CREATE INDEX chunk_source_ts ON chunk(source, ts);

CREATE VIRTUAL TABLE chunk_fts USING fts5(
  title, text, content='chunk', content_rowid='rowid', tokenize='porter unicode61 remove_diacritics 2'
);

-- A deleted chunk's words leave the index's own rows at once, instead of staying in them until a later merge.
INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER chunk_fts_after_insert AFTER INSERT ON chunk BEGIN
  INSERT INTO chunk_fts(rowid, title, text) VALUES (NEW.rowid, NEW.title, NEW.text);
END;

CREATE TRIGGER chunk_fts_after_delete AFTER DELETE ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, title, text) VALUES ('delete', OLD.rowid, OLD.title, OLD.text);
END;

CREATE TRIGGER chunk_fts_after_update AFTER UPDATE OF title, text ON chunk BEGIN
  INSERT INTO chunk_fts(chunk_fts, rowid, title, text) VALUES ('delete', OLD.rowid, OLD.title, OLD.text);
  INSERT INTO chunk_fts(rowid, title, text) VALUES (NEW.rowid, NEW.title, NEW.text);
END;

CREATE TABLE job (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  run_at TEXT NOT NULL,
  locked_until TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX job_one_open_per_key ON job(kind, key) WHERE status IN ('pending', 'running');
CREATE INDEX job_due ON job(status, run_at);
`
