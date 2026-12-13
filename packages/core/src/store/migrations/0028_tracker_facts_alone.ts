export const SQL = `
-- Facts are read from a tracker's own record alone. What the reading of what people write and say made goes: each claim a model read,
-- each version of a fact of a weaker tier, a status other than asserted or a decision, the names a model read, and the topics. A
-- tracker's facts stay as they were, without the links of the claims that only supported or disputed them.
DELETE FROM fact_claim WHERE fact_id IN (
  SELECT id FROM fact
  WHERE status <> 'asserted' OR tier > 1 OR predicate NOT IN ('owner', 'status', 'due_date')
    OR subject_id IN (SELECT id FROM entity WHERE type = 'topic')
);
DELETE FROM fact
WHERE status <> 'asserted' OR tier > 1 OR predicate NOT IN ('owner', 'status', 'due_date')
  OR subject_id IN (SELECT id FROM entity WHERE type = 'topic');

DELETE FROM claim
WHERE method = 'llm' OR tier > 1 OR predicate NOT IN ('owner', 'status', 'due_date')
  OR subject_id IN (SELECT id FROM entity WHERE type = 'topic');
DELETE FROM fact_claim WHERE claim_id NOT IN (SELECT id FROM claim);

-- An item's own record speaks only of the item: a key another object spoke of was a text's.
DELETE FROM object_key
WHERE predicate NOT IN ('owner', 'status', 'due_date') OR NOT EXISTS (
  SELECT 1 FROM entity e
  WHERE e.id = object_key.subject_id AND e.account_id = object_key.account_id AND e.source = object_key.source
    AND e.object_id = object_key.object_id
);

DELETE FROM alias
WHERE claim_id IS NOT NULL OR origin = 'llm'
  OR (target_kind = 'entity' AND target_id IN (SELECT id FROM entity WHERE type = 'topic'));
DELETE FROM entity WHERE type = 'topic';

-- No handler takes these any more, and a job of a kind nothing handles would wait in the queue for ever.
DELETE FROM job WHERE kind IN ('extract', 'extract-gone');

DROP TABLE decision_question;
DROP TABLE extraction_object;
DROP TABLE extraction_run;

DROP INDEX alias_claim;
ALTER TABLE alias DROP COLUMN claim_id;

-- A check that names a column keeps the column in place, so the claims go into a table made without the quote's.
CREATE TABLE claim_next (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  ordinal INTEGER NOT NULL,
  subject_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('set', 'add', 'remove')),
  value_kind TEXT NOT NULL CHECK (value_kind IN ('none', 'identity', 'category', 'date', 'text')),
  value_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  value_category TEXT,
  effective_from TEXT NOT NULL,
  effective_basis TEXT NOT NULL CHECK (effective_basis IN ('recorded', 'created', 'observed', 'stated', 'said')),
  asserted_at TEXT NOT NULL,
  actor_identity_id TEXT,
  tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 3),
  method TEXT NOT NULL CHECK (method IN ('code', 'llm', 'user')),
  derivation_id TEXT NOT NULL
) STRICT;

INSERT INTO claim_next (id, account_id, source, object_id, event_seq, ordinal, subject_id, predicate, op, value_kind, value_key,
  value_text, value_category, effective_from, effective_basis, asserted_at, actor_identity_id, tier, method, derivation_id)
SELECT id, account_id, source, object_id, event_seq, ordinal, subject_id, predicate, op, value_kind, value_key, value_text,
  value_category, effective_from, effective_basis, asserted_at, actor_identity_id, tier, method, derivation_id
FROM claim ORDER BY rowid;

DROP TABLE claim;
ALTER TABLE claim_next RENAME TO claim;

CREATE INDEX claim_key ON claim(subject_id, predicate);
CREATE INDEX claim_object ON claim(account_id, source, object_id);
CREATE INDEX claim_derivation ON claim(derivation_id);

-- Gone with the table it was on: the keys each object spoke of are kept by it alone.
CREATE TRIGGER object_key_after_claim AFTER INSERT ON claim BEGIN
  INSERT OR IGNORE INTO object_key (account_id, source, object_id, subject_id, predicate)
  VALUES (NEW.account_id, NEW.source, NEW.object_id, NEW.subject_id, NEW.predicate);
END;
`
