export const SQL = `
-- The question each decision claim was read with: a topic's names and label are those of its claims that are left. names is 0
-- for a claim filed on a topic of its own while another topic went by its question.
CREATE TABLE decision_question (
  claim_id TEXT PRIMARY KEY REFERENCES claim(id) ON DELETE CASCADE,
  question TEXT NOT NULL,
  question_norm TEXT NOT NULL,
  names INTEGER NOT NULL CHECK (names IN (0, 1))
) STRICT, WITHOUT ROWID;

CREATE INDEX decision_question_name ON decision_question(question_norm) WHERE names = 1;
`
