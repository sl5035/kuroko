export const SQL = `
-- What a small model found a chunk settles when it read the chunk's title and text for search: one reading of the text as it
-- was, and a note for each sentence the reading wrote. A reading is the chunk's current one only: it goes when the text changes.
CREATE TABLE chunk_reading (
  chunk_rowid INTEGER PRIMARY KEY REFERENCES chunk(rowid) ON DELETE CASCADE,
  text_hash TEXT NOT NULL,
  version TEXT NOT NULL,
  model TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('read', 'unanswered')),
  settles INTEGER NOT NULL CHECK (settles IN (0, 1)),
  read_at TEXT NOT NULL
) STRICT;

-- place is the statement's place in the reply; side is the sentence that says the value or the question it answers.
CREATE TABLE chunk_note (
  rowid INTEGER PRIMARY KEY,
  chunk_rowid INTEGER NOT NULL REFERENCES chunk_reading(chunk_rowid) ON DELETE CASCADE,
  place INTEGER NOT NULL,
  side TEXT NOT NULL CHECK (side IN ('says', 'answers')),
  text TEXT NOT NULL,
  text_hash TEXT NOT NULL,
  UNIQUE (chunk_rowid, place, side)
) STRICT;

-- The chunks that wait to be read, each from its time: with room for a long reply once its first could not be used, and how many
-- of its tries failed, the latest how and when.
CREATE TABLE note_queue (
  chunk_rowid INTEGER PRIMARY KEY REFERENCES chunk(rowid) ON DELETE CASCADE,
  due_at TEXT NOT NULL,
  long_reply INTEGER NOT NULL DEFAULT 0 CHECK (long_reply IN (0, 1)),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  failed_at TEXT
) STRICT;

CREATE INDEX note_queue_due ON note_queue(due_at);

-- A note's vector in an index, as chunk_embedding marks a chunk's: the vector lies in the index's tables of notes.
CREATE TABLE note_embedding (
  note_rowid INTEGER NOT NULL REFERENCES chunk_note(rowid) ON DELETE CASCADE,
  index_name TEXT NOT NULL REFERENCES vector_index(name) ON DELETE CASCADE,
  text_hash TEXT NOT NULL,
  embedded_at TEXT NOT NULL,
  PRIMARY KEY (note_rowid, index_name)
) STRICT;

-- The notes that wait for their vector, put off after a failure as the chunks' queue is.
CREATE TABLE note_embed_queue (
  note_rowid INTEGER NOT NULL REFERENCES chunk_note(rowid) ON DELETE CASCADE,
  index_name TEXT NOT NULL REFERENCES vector_index(name) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  last_error TEXT,
  PRIMARY KEY (note_rowid, index_name)
) STRICT;

CREATE INDEX note_embed_queue_due ON note_embed_queue(index_name, next_at);
`
