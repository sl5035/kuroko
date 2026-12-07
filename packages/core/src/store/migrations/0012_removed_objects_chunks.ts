export const SQL = `
-- A chunk that names an object whose newest version is a removal, and a chunk cut from a version whose content a deletion has
-- erased since, were left to a cut by the build that stored the removal. They go now.
DELETE FROM chunk WHERE rowid IN (
  SELECT o.chunk_rowid FROM chunk_object o
  JOIN object_head h ON h.account_id = o.account_id AND h.source = o.source AND h.object_id = o.object_id
  WHERE h.op <> 'upsert'
  UNION
  SELECT c.rowid FROM chunk c, json_each(c.spans_json) AS span JOIN source_event e ON e.seq = span.value ->> 'eventSeq'
  WHERE e.payload_json IS NULL
  UNION
  -- A later chunk of a thread holds such a version's words in its title alone: the span of its unit that names the title's
  -- object says which version that was.
  SELECT c.rowid FROM chunk c WHERE c.unit_kind = 'thread' AND EXISTS (
    SELECT 1 FROM chunk u, json_each(u.spans_json) AS span JOIN source_event e ON e.seq = span.value ->> 'eventSeq'
    WHERE u.account_id = c.account_id AND u.source = c.source AND u.unit_key = c.unit_key
      AND span.value ->> 'objectId' = c.title_object_id AND e.payload_json IS NULL
  )
);

-- Foreign keys are off in a migration: what refers to such a chunk goes by hand. Its vectors go as the core starts.
DELETE FROM embed_queue WHERE chunk_rowid NOT IN (SELECT rowid FROM chunk);
DELETE FROM chunk_embedding WHERE chunk_rowid NOT IN (SELECT rowid FROM chunk);

-- A cut that was given up is tried again: its unit may have lost a chunk just now, and what else that chunk held is in no search.
-- The queue holds one open job to a key: of the cuts given up for a unit the one asked for last is taken, and none beside an open one.
UPDATE job SET status = 'pending', attempts = 0, last_error = NULL
WHERE id IN (SELECT max(id) FROM job WHERE kind = 'derive' AND status = 'failed' GROUP BY key)
  AND NOT EXISTS (SELECT 1 FROM job open WHERE open.kind = 'derive' AND open.key = job.key AND open.status IN ('pending', 'running'));
`
