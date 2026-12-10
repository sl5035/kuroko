export const SQL = `
-- How the comparison of one stream with everything its source lists stands, when the stream is next compared, and the
-- code and time of the last comparison that was given up, until one ends compared or held.
CREATE TABLE sweep (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  stream TEXT NOT NULL,
  phase TEXT NOT NULL CHECK (phase IN ('idle', 'clearing', 'listing', 'comparing', 'held', 'reading')),
  due_at TEXT NOT NULL,
  started_seq INTEGER,
  cursor_json TEXT,
  position TEXT,
  judged INTEGER NOT NULL DEFAULT 0,
  missing INTEGER NOT NULL DEFAULT 0,
  held_at TEXT,
  failed_at TEXT,
  failed_error TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, stream),
  CHECK ((failed_at IS NULL) = (failed_error IS NULL))
) STRICT;

-- The ids a stream's sweep has gathered. Those its listing named: 'listed', or 'hidden' where the store held the object
-- out of sight then. And, once the listing has ended, those of the stream's live objects it did not name: 'missing'.
CREATE TABLE sweep_item (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  stream TEXT NOT NULL,
  object_id TEXT NOT NULL,
  found TEXT NOT NULL CHECK (found IN ('listed', 'hidden', 'missing')),
  PRIMARY KEY (account_id, stream, object_id)
) STRICT;

CREATE INDEX sweep_item_to_read ON sweep_item(account_id, stream, object_id) WHERE found <> 'listed';

-- The code a run of the stream's own read was refused with, of the two that keep it from being swept or read again by id.
-- Only a run that reads the stream to its window's end clears it.
ALTER TABLE sync_stream ADD COLUMN blocked_by TEXT CHECK (blocked_by IN ('forbidden', 'stream_gone'));
`
