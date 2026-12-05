export const SQL = `
CREATE TABLE model_call (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL,
  cached_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL,
  first_token_ms INTEGER,
  total_ms INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('ok', 'error', 'cancelled', 'timeout', 'stalled')),
  error_code TEXT,
  at TEXT NOT NULL,
  purpose_ref TEXT
) STRICT;

CREATE INDEX model_call_at ON model_call(at);

CREATE TABLE vector_index (
  name TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (model, dimensions)
) STRICT;

CREATE TABLE chunk_embedding (
  chunk_rowid INTEGER NOT NULL REFERENCES chunk(rowid) ON DELETE CASCADE,
  index_name TEXT NOT NULL REFERENCES vector_index(name) ON DELETE CASCADE,
  text_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL,
  PRIMARY KEY (chunk_rowid, index_name)
) STRICT;

CREATE TABLE embed_queue (
  chunk_rowid INTEGER NOT NULL REFERENCES chunk(rowid) ON DELETE CASCADE,
  index_name TEXT NOT NULL REFERENCES vector_index(name) ON DELETE CASCADE,
  text_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  last_error TEXT,
  PRIMARY KEY (chunk_rowid, index_name)
) STRICT;

CREATE INDEX embed_queue_due ON embed_queue(index_name, next_at);

CREATE TABLE answer (
  id TEXT PRIMARY KEY,
  meeting_id TEXT REFERENCES meeting(id) ON DELETE CASCADE,
  asked_at TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('typed', 'manual', 'auto')),
  question TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'cited', 'partial', 'conflicting', 'not_recorded', 'failed', 'cancelled')),
  reason TEXT,
  text TEXT,
  prompt_version TEXT,
  timings_json TEXT
) STRICT;

CREATE INDEX answer_asked_at ON answer(asked_at);
CREATE INDEX answer_meeting ON answer(meeting_id);

CREATE TABLE answer_citation (
  answer_id TEXT NOT NULL REFERENCES answer(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  chunk_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object_id TEXT,
  event_seq INTEGER,
  PRIMARY KEY (answer_id, n)
) STRICT;

CREATE TABLE answer_feedback (
  answer_id TEXT PRIMARY KEY REFERENCES answer(id) ON DELETE CASCADE,
  verdict TEXT NOT NULL CHECK (verdict IN ('right', 'wrong')),
  at TEXT NOT NULL
) STRICT;

CREATE TABLE read_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  actor TEXT NOT NULL,
  purpose_ref TEXT,
  chunk_id TEXT NOT NULL
) STRICT;

CREATE INDEX read_audit_at ON read_audit(at);
`
