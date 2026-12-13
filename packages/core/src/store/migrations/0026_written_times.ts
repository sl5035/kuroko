export const SQL = `
-- When each line of a document was first written: the time of the earliest version the log keeps that holds it, by a hash of the
-- line's words. A hash of a line is that line's content, so it goes when the content does.
CREATE TABLE document_line (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  line_hash TEXT NOT NULL,
  first_at TEXT NOT NULL,
  PRIMARY KEY (account_id, source, object_id, line_hash)
) STRICT;

-- The newest event of each document whose lines the table above holds: the versions after it are still to be read.
CREATE TABLE document_line_seen (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, source, object_id)
) STRICT;
`
