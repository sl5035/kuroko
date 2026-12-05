export const SQL = `
-- The hash of a content that was erased tells whether a guess at a short text is right, so it goes with the content.
DROP TRIGGER source_event_update_only_erases;

CREATE TRIGGER source_event_update_only_erases
BEFORE UPDATE ON source_event
WHEN NOT (
  NEW.payload_json IS NULL
  AND NEW.seq = OLD.seq AND NEW.event_id = OLD.event_id AND NEW.account_id = OLD.account_id
  AND NEW.source = OLD.source AND NEW.kind = OLD.kind AND NEW.object_id = OLD.object_id
  AND NEW.source_version = OLD.source_version AND NEW.op = OLD.op AND NEW.via = OLD.via
  AND NEW.occurred_at = OLD.occurred_at AND NEW.received_at = OLD.received_at
  AND NEW.actor_ref IS OLD.actor_ref AND NEW.content_hash IN (OLD.content_hash, '') AND NEW.visibility = OLD.visibility
)
BEGIN
  SELECT RAISE(ABORT, 'source_event is append-only: an update may only erase a payload and its hash');
END;

-- An event stored before this kept the hash of what it had held, and one that never held content the hash of none.
UPDATE source_event SET content_hash = '' WHERE payload_json IS NULL AND content_hash <> '';
`
