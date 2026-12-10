export const SQL = `
-- An answer can be prepared before anyone asked: the kind 'suggested', hidden until it is shown. shown_at is when it was first
-- shown, and null only for such an answer while it is hidden. A check cannot be widened in place, so the table is made again.
CREATE TABLE answer_next (
  id TEXT PRIMARY KEY,
  meeting_id TEXT REFERENCES meeting(id) ON DELETE CASCADE,
  asked_at TEXT NOT NULL,
  trigger TEXT NOT NULL CHECK (trigger IN ('typed', 'manual', 'auto', 'suggested')),
  question TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('running', 'cited', 'partial', 'conflicting', 'not_recorded', 'failed', 'cancelled')),
  reason TEXT,
  text TEXT,
  prompt_version TEXT,
  timings_json TEXT,
  lines_json TEXT,
  check_version TEXT,
  trail_json TEXT,
  follow_up_at TEXT,
  follow_up_version TEXT,
  shown_at TEXT,
  CHECK (shown_at IS NOT NULL OR trigger = 'suggested')
) STRICT;

INSERT INTO answer_next (id, meeting_id, asked_at, trigger, question, state, reason, text, prompt_version, timings_json, lines_json,
  check_version, trail_json, follow_up_at, follow_up_version, shown_at)
SELECT id, meeting_id, asked_at, trigger, question, state, reason, text, prompt_version, timings_json, lines_json, check_version,
  trail_json, follow_up_at, follow_up_version, asked_at
FROM answer;

DROP TABLE answer;
ALTER TABLE answer_next RENAME TO answer;
CREATE INDEX answer_asked_at ON answer(asked_at);
CREATE INDEX answer_meeting ON answer(meeting_id);

-- What came of a candidate's prepared answer and its chip: the answer, until it is erased unshown; a code, once it is
-- decided; and how long after the turn's end the chip appeared. None of it is anything that was said.
ALTER TABLE question_candidate ADD COLUMN answer_id TEXT REFERENCES answer(id) ON DELETE SET NULL;
ALTER TABLE question_candidate ADD COLUMN chip TEXT CHECK (chip IN ('budget', 'capped', 'paused', 'topic', 'off', 'taken',
  'not_ready', 'not_confirmed', 'gap', 'speaking', 'ended', 'opened', 'dismissed', 'expired', 'replaced', 'erased'));
ALTER TABLE question_candidate ADD COLUMN chip_ms INTEGER CHECK (chip_ms >= 0);
`
