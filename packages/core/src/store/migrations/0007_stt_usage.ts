export const SQL = `
-- One row for each speech-to-text stream, kept for its cost: it outlives its meeting, and then names none.
CREATE TABLE stt_usage (
  id TEXT PRIMARY KEY,
  meeting_id TEXT REFERENCES meeting(id) ON DELETE SET NULL,
  channel TEXT NOT NULL CHECK (channel IN ('microphone', 'system')),
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  opened_at TEXT NOT NULL,
  open_ms INTEGER NOT NULL CHECK (open_ms >= 0),
  audio_ms INTEGER NOT NULL CHECK (audio_ms >= 0),
  keyterms INTEGER NOT NULL CHECK (keyterms IN (0, 1)),
  cost_usd REAL,
  closed INTEGER NOT NULL CHECK (closed IN (0, 1))
) STRICT;

CREATE INDEX stt_usage_opened_at ON stt_usage(opened_at);
CREATE INDEX stt_usage_meeting ON stt_usage(meeting_id);
`
