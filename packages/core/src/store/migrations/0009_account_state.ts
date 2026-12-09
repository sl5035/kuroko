export const SQL = `
-- Whether the core connected the account itself and so runs it, and whether what it reads has been chosen. An account
-- stored before this is neither: the meetings' own account and a loaded workspace are listed, and nothing runs them.
ALTER TABLE source_account ADD COLUMN managed INTEGER NOT NULL DEFAULT 0 CHECK (managed IN (0, 1));
ALTER TABLE source_account ADD COLUMN configured INTEGER NOT NULL DEFAULT 0 CHECK (configured IN (0, 1));

-- The streams the account's configuration reads, as its connector named them when that was chosen: a JSON list of names.
ALTER TABLE source_account ADD COLUMN streams_json TEXT;

-- Who the account's credential acts as: the id in the form of a person's id, and the name to show.
ALTER TABLE source_account ADD COLUMN identity_ref TEXT;
ALTER TABLE source_account ADD COLUMN identity_name TEXT;

-- The last check of the credential: when it ended and, where it could not be made, why. Then what the source last
-- answered: the problem's code, when the credential stops working, and as JSON what it lacks and what can be chosen.
ALTER TABLE source_account ADD COLUMN checked_at TEXT;
ALTER TABLE source_account ADD COLUMN check_error TEXT;
ALTER TABLE source_account ADD COLUMN check_problem TEXT CHECK (check_problem IN ('auth_failed', 'forbidden'));
ALTER TABLE source_account ADD COLUMN check_expires_at TEXT;
ALTER TABLE source_account ADD COLUMN check_json TEXT;

-- Whether the stream is being read again from its start: what that read stores is marked as reconciling.
ALTER TABLE sync_stream ADD COLUMN reconcile INTEGER NOT NULL DEFAULT 0 CHECK (reconcile IN (0, 1));
`
