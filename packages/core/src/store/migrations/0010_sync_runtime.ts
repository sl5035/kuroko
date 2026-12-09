export const SQL = `
-- Until when an account's source is asked nothing more, by the budget that ran out: the source refused for asking too often,
-- or Kuroko keeps a pace of its own. The empty text stands for a budget nobody named.
CREATE TABLE sync_limit (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  limited_until TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (account_id, resource)
) STRICT;

-- How many runs of the stream in a row found its source unavailable.
ALTER TABLE sync_stream ADD COLUMN unavailable_runs INTEGER NOT NULL DEFAULT 0;
`
