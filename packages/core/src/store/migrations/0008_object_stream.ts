export const SQL = `
-- The stream an object's newest version was read in: a sweep of one stream asks which live objects are that stream's.
-- An object stored before this has none, and is never judged missing.
ALTER TABLE object_head ADD COLUMN stream TEXT;

CREATE INDEX object_head_stream ON object_head(account_id, stream, source, object_id) WHERE stream IS NOT NULL;
`
