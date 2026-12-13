export const SQL = `
-- Since when each line of a document has stood in it, by a hash of the line's words: the time of the earliest version of the run of
-- versions, in time order, that ends at the latest one holding it, which is last_seq. A hash of a line is that line's content, so it
-- goes when the content does.
CREATE TABLE document_line (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  line_hash TEXT NOT NULL,
  first_at TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, source, object_id, line_hash)
) STRICT;

-- How far the table above has read each document: the newest event read, and the latest version read in time order, by its event
-- and its time. A version stored later is read on from there, or, where it is older than that one, with every other again.
CREATE TABLE document_line_seen (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  through_seq INTEGER NOT NULL,
  latest_seq INTEGER NOT NULL,
  latest_at TEXT NOT NULL,
  PRIMARY KEY (account_id, source, object_id)
) STRICT;
`
