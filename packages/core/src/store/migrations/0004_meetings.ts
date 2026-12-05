export const SQL = `
CREATE TABLE meeting (
  id TEXT PRIMARY KEY,
  title TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  status TEXT NOT NULL CHECK (status IN ('live', 'paused', 'finished', 'interrupted')),
  keep INTEGER NOT NULL CHECK (keep IN (0, 1)),
  calendar_event_id TEXT
) STRICT;

CREATE INDEX meeting_started_at ON meeting(started_at);

CREATE TABLE meeting_segment (
  meeting_id TEXT NOT NULL REFERENCES meeting(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  channel TEXT NOT NULL CHECK (channel IN ('microphone', 'system')),
  speaker_ref TEXT,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  words_json TEXT,
  is_echo INTEGER NOT NULL DEFAULT 0 CHECK (is_echo IN (0, 1)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (meeting_id, seq)
) STRICT;
`
