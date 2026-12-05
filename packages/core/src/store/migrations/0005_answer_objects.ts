export const SQL = `
-- Every object an excerpt an answer cites was cut from: it finds the answers whose lines copied an object's words.
CREATE TABLE answer_object (
  answer_id TEXT NOT NULL REFERENCES answer(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  PRIMARY KEY (answer_id, account_id, source, object_id)
) STRICT;

CREATE INDEX answer_object_object ON answer_object(account_id, source, object_id);

-- An answer stored before this names one object for each citation: the log's row of that version says whose it is.
INSERT OR IGNORE INTO answer_object (answer_id, account_id, source, object_id)
SELECT c.answer_id, e.account_id, e.source, e.object_id
FROM answer_citation c JOIN source_event e ON e.seq = c.event_seq;

-- The chunk it cites, as that stands now, names the others.
INSERT OR IGNORE INTO answer_object (answer_id, account_id, source, object_id)
SELECT c.answer_id, k.account_id, k.source, json_extract(span.value, '$.objectId')
FROM answer_citation c JOIN chunk k ON k.id = c.chunk_id, json_each(k.spans_json) AS span;

-- What such an answer said goes where its source has been deleted since, or the account it was read through removed.
UPDATE answer SET text = NULL WHERE text IS NOT NULL AND (
  id IN (
    SELECT o.answer_id FROM answer_object o
    JOIN object_head h ON h.account_id = o.account_id AND h.source = o.source AND h.object_id = o.object_id
    WHERE h.op = 'tombstone'
  )
  OR id IN (
    SELECT c.answer_id FROM answer_citation c
    WHERE c.event_seq IS NOT NULL AND NOT EXISTS (SELECT 1 FROM source_event e WHERE e.seq = c.event_seq)
  )
);
`
