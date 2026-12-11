export const SQL = `
-- Every key the claims read from an object have spoken of, kept while the object lasts: a deletion and a removal find in it a key
-- the object spoke of before it was last read again, whose retracted versions can still hold what it said.
CREATE TABLE object_key (
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL,
  PRIMARY KEY (account_id, source, object_id, subject_id, predicate)
) STRICT, WITHOUT ROWID;

-- The cascade from an entity finds its rows by this.
CREATE INDEX object_key_subject ON object_key(subject_id);

-- Kept by a trigger, as the full-text index is, so that no writer of a claim has to remember it.
CREATE TRIGGER object_key_after_claim AFTER INSERT ON claim BEGIN
  INSERT OR IGNORE INTO object_key (account_id, source, object_id, subject_id, predicate)
  VALUES (NEW.account_id, NEW.source, NEW.object_id, NEW.subject_id, NEW.predicate);
END;

INSERT OR IGNORE INTO object_key (account_id, source, object_id, subject_id, predicate)
SELECT account_id, source, object_id, subject_id, predicate FROM claim;

-- Every object whose words a stored reading of a unit sent the extraction model: its lines, the lines said before them, what its
-- title names, the items and the people it was told of. A deletion of any of them takes all that reading gave, from any object.
CREATE TABLE extraction_object (
  derivation_id TEXT NOT NULL REFERENCES extraction_run(derivation_id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  source TEXT NOT NULL,
  object_id TEXT NOT NULL,
  PRIMARY KEY (derivation_id, account_id, source, object_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX extraction_object_object ON extraction_object(account_id, source, object_id);
`
