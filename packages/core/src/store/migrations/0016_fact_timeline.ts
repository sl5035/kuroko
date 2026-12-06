export const SQL = `
-- People. A principal is one person, with no name until a source gives one; an identity is that person as one source knows them.
CREATE TABLE principal (
  id TEXT PRIMARY KEY,
  display_name TEXT,
  is_self INTEGER NOT NULL DEFAULT 0 CHECK (is_self IN (0, 1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE identity (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  handle TEXT,
  display_name TEXT,
  email_norm TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('person', 'bot', 'unknown')),
  principal_id TEXT NOT NULL REFERENCES principal(id),
  link_method TEXT NOT NULL CHECK (link_method IN ('alone', 'source_id', 'email', 'noreply', 'user')),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  UNIQUE (account_id, source, external_id)
) STRICT;

CREATE INDEX identity_principal ON identity(principal_id);
CREATE INDEX identity_email ON identity(email_norm) WHERE email_norm IS NOT NULL;

-- What the user decided about who is who. The code only ever adds a row, so that each decision can be undone by its inverse.
CREATE TABLE identity_decision (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  identity_id TEXT NOT NULL,
  from_principal TEXT NOT NULL,
  to_principal TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('merge', 'split', 'undo'))
) STRICT;

-- Things a fact can be about: an issue, a pull request, a document, a project, a repository, a channel, a topic.
CREATE TABLE entity (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('issue', 'pull_request', 'document', 'project', 'repository', 'channel', 'topic')),
  account_id TEXT REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT,
  object_id TEXT,
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (account_id, source, object_id)
) STRICT;

-- Every name a person or a thing goes by. A name a source gave a person is that identity's, so that it can go with its account.
-- The exact lookup reads alias_norm; the fuzzy one reads the trigram index.
CREATE TABLE alias (
  rowid INTEGER PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('principal', 'identity', 'entity')),
  target_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  alias_norm TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('key', 'name', 'given', 'handle', 'title', 'phrase')),
  origin TEXT NOT NULL CHECK (origin IN ('code', 'llm', 'user')),
  claim_id TEXT,
  UNIQUE (target_kind, target_id, alias_norm)
) STRICT;

CREATE INDEX alias_norm ON alias(alias_norm);
CREATE INDEX alias_claim ON alias(claim_id) WHERE claim_id IS NOT NULL;

CREATE VIRTUAL TABLE alias_tri USING fts5(alias_norm, content='alias', content_rowid='rowid', tokenize='trigram');
INSERT INTO alias_tri(alias_tri, rank) VALUES ('secure-delete', 1);

CREATE TRIGGER alias_tri_after_insert AFTER INSERT ON alias BEGIN
  INSERT INTO alias_tri(rowid, alias_norm) VALUES (NEW.rowid, NEW.alias_norm);
END;

CREATE TRIGGER alias_tri_after_delete AFTER DELETE ON alias BEGIN
  INSERT INTO alias_tri(alias_tri, rowid, alias_norm) VALUES ('delete', OLD.rowid, OLD.alias_norm);
END;

-- No column list: a row id written as _rowid_ or oid slips past one, and the index would keep the row's old id.
CREATE TRIGGER alias_tri_after_update AFTER UPDATE ON alias BEGIN
  INSERT INTO alias_tri(alias_tri, rowid, alias_norm) VALUES ('delete', OLD.rowid, OLD.alias_norm);
  INSERT INTO alias_tri(rowid, alias_norm) VALUES (NEW.rowid, NEW.alias_norm);
END;

-- One assertion read from one stored version of one object: the unit of evidence.
-- Derived; the code that writes claims replaces a row and never changes one.
CREATE TABLE claim (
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
  speech_act TEXT,
  quote_start INTEGER,
  quote_end INTEGER,
  derivation_id TEXT NOT NULL,
  CHECK ((method = 'llm') = (quote_start IS NOT NULL AND quote_end IS NOT NULL AND speech_act IS NOT NULL))
) STRICT;

CREATE INDEX claim_key ON claim(subject_id, predicate);
CREATE INDEX claim_object ON claim(account_id, source, object_id);
CREATE INDEX claim_derivation ON claim(derivation_id);

-- That an extraction ran for one state of one unit, so that a unit that states nothing is not asked about again.
CREATE TABLE extraction_run (
  derivation_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES source_account(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  unit_key TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  proposed INTEGER NOT NULL,
  kept INTEGER NOT NULL,
  at TEXT NOT NULL
) STRICT;

CREATE INDEX extraction_run_unit ON extraction_run(account_id, source, unit_key);

-- One version of one stretch of the timeline. A row never changes, except that it can be retracted once.
CREATE TABLE fact (
  id INTEGER PRIMARY KEY,
  episode_id TEXT NOT NULL,
  subject_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  predicate TEXT NOT NULL,
  single INTEGER NOT NULL CHECK (single IN (0, 1)),
  value_kind TEXT NOT NULL CHECK (value_kind IN ('none', 'identity', 'category', 'date', 'text')),
  value_key TEXT NOT NULL,
  value_text TEXT NOT NULL,
  value_category TEXT,
  valid_from TEXT NOT NULL,
  valid_to TEXT,
  closed_by TEXT,
  status TEXT NOT NULL CHECK (status IN ('asserted', 'proposed', 'disputed')),
  tier INTEGER NOT NULL CHECK (tier BETWEEN 0 AND 3),
  recorded_at TEXT NOT NULL,
  retracted_at TEXT,
  retract_reason TEXT CHECK (retract_reason IN ('closed', 'rebounded', 'restated', 'gone')),
  CHECK (valid_to IS NULL OR valid_to > valid_from),
  CHECK (retracted_at IS NULL OR retracted_at >= recorded_at),
  CHECK ((retracted_at IS NULL) = (retract_reason IS NULL)),
  CHECK (closed_by IS NULL OR valid_to IS NOT NULL)
) STRICT;

-- Every version of a key, newest stretch first: the entity route, the reads as of a moment, and the cascade from entity.
CREATE INDEX fact_key ON fact(subject_id, predicate, valid_from DESC);
CREATE INDEX fact_episode ON fact(episode_id);
CREATE INDEX fact_retracted ON fact(retracted_at) WHERE retracted_at IS NOT NULL;
CREATE INDEX fact_value ON fact(value_key, predicate) WHERE retracted_at IS NULL AND valid_to IS NULL;

CREATE UNIQUE INDEX fact_one_current ON fact(subject_id, predicate)
  WHERE single = 1 AND status = 'asserted' AND valid_to IS NULL AND retracted_at IS NULL;

CREATE UNIQUE INDEX fact_one_version ON fact(episode_id) WHERE retracted_at IS NULL;

CREATE TRIGGER fact_update_only_retracts
BEFORE UPDATE ON fact
WHEN NOT (
  OLD.retracted_at IS NULL AND NEW.retracted_at IS NOT NULL AND NEW.retract_reason IS NOT NULL
  AND NEW.id = OLD.id AND NEW.episode_id = OLD.episode_id AND NEW.subject_id = OLD.subject_id
  AND NEW.predicate = OLD.predicate AND NEW.single = OLD.single AND NEW.value_kind = OLD.value_kind
  AND NEW.value_key = OLD.value_key AND NEW.value_text = OLD.value_text AND NEW.value_category IS OLD.value_category
  AND NEW.valid_from = OLD.valid_from AND NEW.valid_to IS OLD.valid_to AND NEW.closed_by IS OLD.closed_by
  AND NEW.status = OLD.status AND NEW.tier = OLD.tier AND NEW.recorded_at = OLD.recorded_at
)
BEGIN
  SELECT RAISE(ABORT, 'fact is append-only: an update may only retract a believed row, once');
END;

CREATE TRIGGER fact_no_overlap
BEFORE INSERT ON fact
WHEN NEW.single = 1 AND NEW.status = 'asserted'
BEGIN
  SELECT RAISE(ABORT, 'fact overlaps a believed stretch of the same single-valued predicate')
  WHERE EXISTS (
    SELECT 1 FROM fact f
    WHERE f.subject_id = NEW.subject_id AND f.predicate = NEW.predicate
      AND f.single = 1 AND f.status = 'asserted' AND f.retracted_at IS NULL
      AND f.valid_from < COALESCE(NEW.valid_to, '9999-12-31T23:59:59.999Z')
      AND NEW.valid_from < COALESCE(f.valid_to, '9999-12-31T23:59:59.999Z')
  );
END;

CREATE TRIGGER fact_closed_by_later
BEFORE INSERT ON fact
WHEN NEW.closed_by IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'fact.closed_by must name a believed stretch of the same key that starts when this one ends')
  WHERE NOT EXISTS (
    SELECT 1 FROM fact f
    WHERE f.episode_id = NEW.closed_by AND f.retracted_at IS NULL
      AND f.subject_id = NEW.subject_id AND f.predicate = NEW.predicate
      AND f.valid_from = NEW.valid_to
  );
END;

-- Which claims a fact version rests on, and how. A claim that goes takes its links; the caller removes the facts first.
CREATE TABLE fact_claim (
  fact_id INTEGER NOT NULL REFERENCES fact(id) ON DELETE CASCADE,
  claim_id TEXT NOT NULL REFERENCES claim(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('basis', 'corroborates', 'closes', 'disputes')),
  PRIMARY KEY (fact_id, claim_id, role)
) STRICT, WITHOUT ROWID;

CREATE INDEX fact_claim_claim ON fact_claim(claim_id);
`
