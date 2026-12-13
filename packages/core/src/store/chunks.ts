import { z } from "zod"
import { KurokoError } from "../platform/errors"
import type { Db } from "./database"
import { readHead, type ObjectRef, type Visibility } from "./events"
import { removeVectors, syncChunkVectors } from "./vectors"

/** Names one unit: the thing chunks are cut from. */
export interface UnitRef {
  accountId: string
  source: string
  unitKey: string
}

/** The part of a chunk's text that came from one object, `text.slice(start, end)`, in the version the event at `eventSeq` holds. */
export interface ChunkSpan {
  objectId: string
  eventSeq: number
  start: number
  end: number
}

export interface ChunkRow extends UnitRef {
  id: string
  ordinal: number
  unitKind: string
  title: string
  text: string
  spans: ChunkSpan[]
  /** The hash of what the chunk is embedded as, its title and its text: it tells whether a vector is still the chunk's. */
  textHash: string
  metaHash: string
  url: string | null
  ts: string
  visibility: Visibility
  derivationId: string
  /** The object the title holds words of beside those the spans name: a thread's first message, what a comment was made on. */
  titleObjectId: string | null
}

/** What tells whether a stored chunk still says what its unit says, and whether it was cut from the versions the unit now holds. */
export interface ChunkHashes {
  ordinal: number
  textHash: string
  metaHash: string
  /** The chunk's spans as they are stored. */
  spansJson: string
  titleObjectId: string | null
}

interface StoredChunk extends Omit<ChunkRow, "spans"> {
  spansJson: string
}

const SPANS_SCHEMA = z.array(z.strictObject({ objectId: z.string(), eventSeq: z.int(), start: z.int(), end: z.int() }))
const CHUNK_COLUMNS = `id, account_id AS accountId, source, unit_key AS unitKey, ordinal, unit_kind AS unitKind, title, text,
  spans_json AS spansJson, text_hash AS textHash, meta_hash AS metaHash, url, ts, visibility, derivation_id AS derivationId,
  title_object_id AS titleObjectId`

/**
 * The rows of the chunks cut from the lines of one meeting, under whatever account they came in. Its units are keyed
 * `meeting:<id>:<number>`, and an id can hold a colon itself, so what follows the id has to be a number and nothing more.
 */
export function meetingChunkRowids(db: Db, meetingId: string): number[] {
  // Asked account by account: the index that finds a unit by its key begins with the account and the source.
  const rows = db.all<{ rowid: number }>(
    `SELECT c.rowid FROM source_account a
     CROSS JOIN chunk c ON c.account_id = a.id AND c.source = 'meeting' AND c.unit_key >= ?1 AND c.unit_key < ?2
     WHERE substr(c.unit_key, length(?1) + 1) NOT GLOB '*[^0-9]*'`,
    `meeting:${meetingId}:`,
    `meeting:${meetingId};`
  )
  return rows.map((row) => row.rowid)
}

/** The chunk with this id, or undefined when its unit no longer has one there, or its account is being removed. */
export function readChunk(db: Db, id: string): ChunkRow | undefined {
  const row = db.get<StoredChunk>(
    `SELECT ${CHUNK_COLUMNS} FROM chunk
     WHERE id = ? AND account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')`,
    id
  )
  return row === undefined ? undefined : chunkOf(row)
}

function chunkOf({ spansJson, ...chunk }: StoredChunk): ChunkRow {
  return { ...chunk, spans: SPANS_SCHEMA.parse(JSON.parse(spansJson)) }
}

/**
 * The chunks that hold text of an object, in the order of their units, without those of an account that is being removed.
 * It reads every chunk of the source once: for development and evaluation, never for a live path.
 */
export function chunksHolding(db: Db, object: { source: string; objectId: string }): ChunkRow[] {
  const holding = db.all<{ id: string }>(
    `SELECT id FROM chunk
     WHERE source = ? AND account_id NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
       AND EXISTS (SELECT 1 FROM json_each(chunk.spans_json) WHERE json_extract(value, '$.objectId') = ?)
     ORDER BY account_id, unit_key, ordinal`,
    object.source,
    object.objectId
  )
  return holding.flatMap(({ id }) => readChunk(db, id) ?? [])
}

/**
 * The chunks of an object that is a unit by itself, as an issue and a pull request are, in their order: such a unit is
 * keyed `object:<id>`. None for an account that is being removed.
 */
export function ownUnitChunks(db: Db, { accountId, source, objectId }: ObjectRef): ChunkRow[] {
  const rows = db.all<StoredChunk>(
    `SELECT ${CHUNK_COLUMNS} FROM chunk
     WHERE account_id = ?1 AND source = ?2 AND unit_key = ?3
       AND ?1 NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY ordinal`,
    accountId,
    source,
    `object:${objectId}`
  )
  return rows.map(chunkOf)
}

/** The chunks that hold words of one stored version of an object, in the order of unit and ordinal; none of an account on its way out. */
export function versionChunks(db: Db, { accountId, source, objectId, eventSeq }: ObjectRef & { eventSeq: number }): ChunkRow[] {
  // The names a chunk holds include the object its title was taken from, which holds no words of the chunk's text.
  const rows = db.all<StoredChunk>(
    `SELECT ${CHUNK_COLUMNS} FROM chunk
     WHERE rowid IN (SELECT chunk_rowid FROM chunk_object WHERE account_id = ?1 AND source = ?2 AND object_id = ?3)
       AND ?1 NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY unit_key, ordinal`,
    accountId,
    source,
    objectId
  )
  return rows.map(chunkOf).filter((chunk) => chunk.spans.some((span) => span.objectId === objectId && span.eventSeq === eventSeq))
}

/** Whether a chunk was cut from the version that is its object's live one, for every object in it. */
export function cutFromLive(db: Db, { accountId, source, spans }: ChunkRow): boolean {
  return spans.every(({ objectId, eventSeq }) => readHead(db, { accountId, source, objectId })?.latestSeq === eventSeq)
}

/** The chunks of a unit whose places lie within `reach` of `ordinal`, in their order; none of an account that is being removed. */
export function unitWindow(db: Db, { accountId, source, unitKey }: UnitRef, ordinal: number, reach: number): ChunkRow[] {
  const rows = db.all<StoredChunk>(
    `SELECT ${CHUNK_COLUMNS} FROM chunk
     WHERE account_id = ?1 AND source = ?2 AND unit_key = ?3 AND ordinal BETWEEN ?4 AND ?5
       AND ?1 NOT IN (SELECT id FROM source_account WHERE status = 'disconnected')
     ORDER BY ordinal`,
    accountId,
    source,
    unitKey,
    ordinal - reach,
    ordinal + reach
  )
  return rows.map(chunkOf)
}

/** The hashes and spans of a unit's chunks, and the object the title of each names, in order. */
export function unitChunkHashes(db: Db, { accountId, source, unitKey }: UnitRef): ChunkHashes[] {
  return db.all<ChunkHashes>(
    `SELECT ordinal, text_hash AS textHash, meta_hash AS metaHash, spans_json AS spansJson, title_object_id AS titleObjectId
     FROM chunk WHERE account_id = ? AND source = ? AND unit_key = ? ORDER BY ordinal`,
    accountId,
    source,
    unitKey
  )
}

/**
 * The units of an account that hold chunks, each once, in the order of source and key: at most `limit` of them, those
 * that follow `after` when it is given.
 */
export function chunkedUnits(db: Db, page: { accountId: string; after?: Pick<UnitRef, "source" | "unitKey">; limit: number }): UnitRef[] {
  return db.all<UnitRef>(
    `SELECT DISTINCT account_id AS accountId, source, unit_key AS unitKey FROM chunk
     WHERE account_id = ? AND (source, unit_key) > (?, ?) ORDER BY source, unit_key LIMIT ?`,
    page.accountId,
    page.after?.source ?? "",
    page.after?.unitKey ?? "",
    page.limit
  )
}

/**
 * The units of an account of these kinds that hold no direct message, found by their first chunk as a reading finds them: oldest first
 * by the time of their newest version, each by the first object of that chunk.
 */
export function unitsByAge(db: Db, accountId: string, kinds: readonly string[]): { source: string; objectId: string }[] {
  return db.all<{ source: string; objectId: string }>(
    `SELECT source, json_extract(spans_json, '$[0].objectId') AS objectId FROM chunk
     WHERE account_id = ? AND ordinal = 0 AND visibility <> 'dm' AND unit_kind IN (${kinds.map(() => "?").join(", ")})
     ORDER BY ts, source, unit_key`,
    accountId,
    ...kinds
  )
}

/**
 * Stores a chunk in its unit's place for that ordinal. A chunk already there keeps its row, so what points at the row still
 * does, and a title and a text that are what the row holds are not written again, which leaves the full-text index alone.
 */
export function writeChunk(db: Db, chunk: ChunkRow): void {
  const { accountId, source, unitKey, ordinal, title, text } = chunk
  const rest = [
    chunk.id,
    chunk.unitKind,
    JSON.stringify(chunk.spans),
    chunk.textHash,
    chunk.metaHash,
    chunk.url,
    chunk.ts,
    chunk.visibility,
    chunk.derivationId,
    chunk.titleObjectId
  ]
  // An update that names the title or the text takes the row out of the full-text index and puts it back, also when neither changed.
  const kept = db.run(
    `UPDATE chunk SET id = ?, unit_kind = ?, spans_json = ?, text_hash = ?, meta_hash = ?, url = ?, ts = ?, visibility = ?,
       derivation_id = ?, title_object_id = ?
     WHERE account_id = ? AND source = ? AND unit_key = ? AND ordinal = ? AND title = ? AND text = ?`,
    ...rest,
    accountId,
    source,
    unitKey,
    ordinal,
    title,
    text
  )
  if (kept.changes === 0) {
    db.run(
      `INSERT INTO chunk (id, unit_kind, spans_json, text_hash, meta_hash, url, ts, visibility, derivation_id, title_object_id,
         account_id, source, unit_key, ordinal, title, text)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, source, unit_key, ordinal) DO UPDATE SET
         id = excluded.id, unit_kind = excluded.unit_kind, title = excluded.title, text = excluded.text, spans_json = excluded.spans_json,
         text_hash = excluded.text_hash, meta_hash = excluded.meta_hash, url = excluded.url, ts = excluded.ts,
         visibility = excluded.visibility, derivation_id = excluded.derivation_id, title_object_id = excluded.title_object_id`,
      ...rest,
      accountId,
      source,
      unitKey,
      ordinal,
      title,
      text
    )
    // A chunk that says something else leaves the queue of chunks to read: queued anew, no failed try of its old words counts.
    db.run("DELETE FROM note_queue WHERE chunk_rowid = (SELECT rowid FROM chunk WHERE id = ?)", chunk.id)
  }
  syncChunkVectors(db, chunk)
}

/**
 * Renews the note of which versions a chunk was cut from and of what its title names, for one whose title and text stay as
 * they are: neither is written, so the full-text index is left alone.
 */
export function writeChunkSpans(
  db: Db,
  { accountId, source, unitKey }: UnitRef,
  ordinal: number,
  cut: { spans: ChunkSpan[]; titleObjectId: string | null; derivationId: string }
): void {
  db.run(
    `UPDATE chunk SET spans_json = ?, title_object_id = ?, derivation_id = ?
     WHERE account_id = ? AND source = ? AND unit_key = ? AND ordinal = ?`,
    JSON.stringify(cut.spans),
    cut.titleObjectId,
    cut.derivationId,
    accountId,
    source,
    unitKey,
    ordinal
  )
}

/** Deletes a unit's chunks from `firstOrdinal` on, each with its vectors and its notes, and returns how many there were. */
export function deleteChunksFrom(db: Db, { accountId, source, unitKey }: UnitRef, firstOrdinal: number): number {
  return db.transaction(() => {
    const found = db.all<{ rowid: number }>(
      "SELECT rowid FROM chunk WHERE account_id = ? AND source = ? AND unit_key = ? AND ordinal >= ?",
      accountId,
      source,
      unitKey,
      firstOrdinal
    )
    const rowids = found.map((chunk) => chunk.rowid)
    deleteChunkRows(db, rowids)
    return rowids.length
  })
}

/**
 * Deletes chunks by their rows, each with its vectors and, by the foreign keys, its reading and notes. The vectors go first: those
 * of a chunk's notes are found through the notes, which go with the chunk.
 */
function deleteChunkRows(db: Db, rowids: readonly number[]): void {
  if (rowids.length === 0) return
  db.transaction(() => {
    removeVectors(db, rowids)
    db.run("DELETE FROM chunk WHERE rowid IN (SELECT value FROM json_each(?))", JSON.stringify(rowids))
  })
}

/** How many chunks name the object, in a span or as what its title was taken from: what a removal of it would take away. */
export function countChunksNaming(db: Db, { accountId, source, objectId }: ObjectRef): number {
  const counted = db.get<{ chunks: number }>(
    "SELECT count(*) AS chunks FROM chunk_object WHERE account_id = ? AND source = ? AND object_id = ?",
    accountId,
    source,
    objectId
  )
  if (counted === undefined) throw new KurokoError("counting the chunks that name an object returned no row")
  return counted.chunks
}

/**
 * Deletes every chunk that names the object, in a span or as what its title was taken from, each with its vectors, and
 * returns the keys of the units they were in, each once.
 */
export function deleteChunksNaming(db: Db, { accountId, source, objectId }: ObjectRef): string[] {
  return db.transaction(() => {
    // The names are asked for the account and the source: asked of the chunks, the engine walks every chunk of the account's source.
    const found = db.all<{ rowid: number; unitKey: string }>(
      `SELECT rowid, unit_key AS unitKey FROM chunk
       WHERE rowid IN (SELECT chunk_rowid FROM chunk_object WHERE account_id = ? AND source = ? AND object_id = ?)`,
      accountId,
      source,
      objectId
    )
    deleteChunkRows(
      db,
      found.map((chunk) => chunk.rowid)
    )
    return [...new Set(found.map((chunk) => chunk.unitKey))]
  })
}
