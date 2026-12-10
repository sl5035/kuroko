export const SQL = `
-- One row: what the backups owe. Written in the transaction of every erasure, and by the backups of a running core.
CREATE TABLE backup_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- When the store first ran with backups, or first erased: the first daily backup is due a day after, while none is there.
  started_at TEXT NOT NULL,
  -- How many erasures were marked, ever, and after how many of them the database file was last rewritten. A backup holds
  -- both as they stood at its moment: what came after it, and whether its file holds anything erased.
  erasures INTEGER NOT NULL DEFAULT 0 CHECK (erasures >= 0),
  rewritten_through INTEGER NOT NULL DEFAULT 0 CHECK (rewritten_through >= 0),
  -- The newest erasure, and the first one that no fresh backup has followed yet.
  erased_at TEXT,
  owed_since TEXT,
  CHECK (rewritten_through <= erasures),
  CHECK ((erasures = 0) = (erased_at IS NULL)),
  CHECK (owed_since IS NULL OR erased_at IS NOT NULL),
  CHECK (owed_since IS NOT NULL OR rewritten_through = erasures)
) STRICT;
`
