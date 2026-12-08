export const SQL = `
-- One row for each line of the other side that the rules took for a question: what it was judged on and what came of it.
-- It holds nothing that was said: a line is named by its number, and the rows go with their meeting.
CREATE TABLE question_candidate (
  id TEXT PRIMARY KEY,
  meeting_id TEXT NOT NULL REFERENCES meeting(id) ON DELETE CASCADE,
  first_seq INTEGER NOT NULL,
  last_seq INTEGER NOT NULL CHECK (last_seq >= first_seq),
  turn_end_ms INTEGER NOT NULL CHECK (turn_end_ms >= 0),
  words INTEGER NOT NULL CHECK (words >= 0),
  shape TEXT NOT NULL CHECK (shape IN ('wh', 'yes_no', 'embedded', 'none')),
  mark INTEGER NOT NULL CHECK (mark IN (0, 1)),
  names INTEGER NOT NULL CHECK (names >= 0),
  joined INTEGER NOT NULL CHECK (joined IN (0, 1)),
  prompt_version TEXT,
  verdict TEXT CHECK (verdict IN ('ask', 'no', 'unfinished')),
  kind TEXT CHECK (kind IN ('owner', 'status', 'date', 'decision', 'location', 'quantity', 'other')),
  outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'judged', 'late', 'failed', 'rationed', 'superseded', 'stopped')),
  classify_ms INTEGER CHECK (classify_ms >= 0),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX question_candidate_meeting ON question_candidate(meeting_id);
`
