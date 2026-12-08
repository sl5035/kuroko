export const SQL = `
-- A calendar's events as the last read of its window found them, apart from the log: never cut into chunks, searched or cited.
-- A read replaces its window's rows; a row goes 7 days after its event ends, or after the last read that stored or confirmed it.
CREATE TABLE calendar_event (
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  starts_at TEXT NOT NULL,
  ends_at TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  organizer_json TEXT,
  attendees_json TEXT NOT NULL,
  conference_url TEXT,
  link TEXT,
  updated_at TEXT,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (account_id, event_id)
) STRICT;

CREATE INDEX calendar_event_by_start ON calendar_event (starts_at);
CREATE INDEX calendar_event_by_end ON calendar_event (ends_at);

-- How the last read of each account's calendar ended: times and a short code, never what the calendar said.
CREATE TABLE calendar_read (
  account_id TEXT PRIMARY KEY REFERENCES source_account(id) ON DELETE CASCADE,
  last_ok_at TEXT,
  last_error TEXT,
  limited_until TEXT,
  updated_at TEXT NOT NULL
) STRICT;
`
