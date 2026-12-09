export const SQL = `
-- An answer stored before this names what its excerpts were cut from, and not what their titles were taken from: the item a
-- comment was made on, a thread's first message. Each version the log still holds of a comment or a reply says which that was.
INSERT OR IGNORE INTO answer_object (answer_id, account_id, source, object_id)
SELECT o.answer_id, o.account_id, o.source, e.payload_json ->> 'parentId'
-- In the order written: each name finds its object's versions by the log's index, where the engine's own order walks the whole log.
FROM answer_object o CROSS JOIN source_event e ON e.account_id = o.account_id AND e.source = o.source AND e.object_id = o.object_id
-- A reply that stood in for a first message that was not there when its thread was cut is not found this way, and stays unnamed.
WHERE e.kind IN ('comment', 'message') AND e.payload_json ->> 'parentId' IS NOT NULL;

-- What an answer said goes where the log holds a deletion of an object it names, whatever that object's newest version is: the
-- deletion found no such answer when it was stored. This takes an answer written after the object was written anew as well.
UPDATE answer SET text = NULL WHERE text IS NOT NULL AND id IN (
  SELECT o.answer_id FROM answer_object o
  WHERE EXISTS (
    SELECT 1 FROM source_event t
    WHERE t.account_id = o.account_id AND t.source = o.source AND t.object_id = o.object_id AND t.op = 'tombstone'
  )
);
`
