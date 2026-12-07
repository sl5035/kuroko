export const SQL = `
-- The object a chunk's title holds words of beside those its spans name: a thread's first message, what a comment was made on.
ALTER TABLE chunk ADD COLUMN title_object_id TEXT;

-- Every object a chunk holds words of: those its spans name, and the one its title was taken from. It finds the chunks a
-- removal takes away. Kept by the triggers below, as the full-text index is, so that no writer of a chunk has to remember it.
CREATE TABLE chunk_object (
  chunk_rowid INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  PRIMARY KEY (chunk_rowid, object_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX chunk_object_object ON chunk_object(account_id, source, object_id);

CREATE TRIGGER chunk_object_after_insert AFTER INSERT ON chunk BEGIN
  INSERT INTO chunk_object (chunk_rowid, account_id, source, object_id)
  SELECT NEW.rowid, NEW.account_id, NEW.source, span.value ->> 'objectId' FROM json_each(NEW.spans_json) AS span
  UNION SELECT NEW.rowid, NEW.account_id, NEW.source, NEW.title_object_id WHERE NEW.title_object_id IS NOT NULL;
END;

CREATE TRIGGER chunk_object_after_update AFTER UPDATE OF spans_json, title_object_id ON chunk BEGIN
  DELETE FROM chunk_object WHERE chunk_rowid = OLD.rowid;
  INSERT INTO chunk_object (chunk_rowid, account_id, source, object_id)
  SELECT NEW.rowid, NEW.account_id, NEW.source, span.value ->> 'objectId' FROM json_each(NEW.spans_json) AS span
  UNION SELECT NEW.rowid, NEW.account_id, NEW.source, NEW.title_object_id WHERE NEW.title_object_id IS NOT NULL;
END;

-- A trigger and no foreign key: a migration runs with foreign keys off, and a row left behind would name whatever chunk is
-- given the row id next.
CREATE TRIGGER chunk_object_after_delete AFTER DELETE ON chunk BEGIN
  DELETE FROM chunk_object WHERE chunk_rowid = OLD.rowid;
END;

-- The chunks stored before this get their names from the trigger too: it fires for every row whose column is set here.
-- Neither the title nor the text is set, which would write the whole full-text index again.
UPDATE chunk SET title_object_id = CASE
  -- Under any title but the bare one, a comment names what the version it was cut from was made on, while the log holds its content.
  WHEN unit_kind = 'comment' AND title <> 'Comment' THEN (
    SELECT e.payload_json ->> 'parentId' FROM source_event e WHERE e.seq = chunk.spans_json ->> '$[0].eventSeq'
  )
  -- A thread names its first message, the one its key names, where a chunk of it was cut from that message.
  WHEN unit_kind = 'thread' AND EXISTS (
    SELECT 1 FROM chunk u, json_each(u.spans_json) AS span
    WHERE u.account_id = chunk.account_id AND u.source = chunk.source AND u.unit_key = chunk.unit_key
      AND span.value ->> 'objectId' = substr(chunk.unit_key, 8)
  ) THEN substr(chunk.unit_key, 8)
  -- Where none was, the oldest reply stood in for it: the one the thread's first chunk opens with.
  WHEN unit_kind = 'thread' THEN (
    SELECT u.spans_json ->> '$[0].objectId' FROM chunk u
    WHERE u.account_id = chunk.account_id AND u.source = chunk.source AND u.unit_key = chunk.unit_key AND u.ordinal = 0
  )
END;
`
