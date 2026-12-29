import { createHash } from "node:crypto"
import { ProviderError, type EmbedOptions, type LlmEvent, type ModelRunner } from "../../src/models/types"
import { seededRandom } from "../../src/platform/random"
import {
  openStore,
  writeChunk,
  writeNoteVectors,
  writeVectors,
  type BudgetClass,
  type ChunkRow,
  type Db,
  type EmbeddingModel,
  type VectorIndex
} from "../../src/store"
import { writeReading } from "../../src/store/notes"
import { ensureVectorIndex, queueUnit } from "../../src/store/vectors"
import { FakeClock, hashEmbedding, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, at, connect, START, type Bench } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { closing } from "../store/support"

/** The made-up embedding model of these tests: vectors of 256 numbers. */
export const WORD_MODEL: EmbeddingModel = { model: "word-hash-1", dimensions: 256 }

/** One call to the stand-in's `embed`, as it was made. */
export interface EmbedCall {
  texts: string[]
  purpose: "document" | "query"
  signal: AbortSignal | undefined
  budget: BudgetClass
}

/**
 * A stand-in for the model runner that needs no model: it gives a text the vector the shared word-hash embedder gives it,
 * so texts that share words lie near each other. `script` holds what the coming calls do before they answer, in order.
 */
export class WordModels implements ModelRunner {
  readonly calls: EmbedCall[] = []
  /** For each coming call to `embed`: an error to fail with, or a promise the call waits for before it answers. */
  readonly script: (Error | Promise<unknown>)[] = []
  /** Whether a call that waits on its script goes on when its signal aborts, where the runner's call ends at once as cancelled. */
  ignoresAbort = false
  /** The texts the provider refuses, each with whatever is sent beside it; none unless the test names some. */
  refuses: (text: string) => boolean = () => false

  /** `model` is the embedding model in use, or null for none. */
  constructor(public model: EmbeddingModel | null = WORD_MODEL) {}

  embedding(): EmbeddingModel | null {
    return this.model
  }

  async embed(texts: string[], purpose: "document" | "query", { signal, budget }: EmbedOptions): Promise<Float32Array[]> {
    this.calls.push({ texts, purpose, signal, budget })
    const step = this.script.shift()
    if (step instanceof Error) throw step
    if (texts.some(this.refuses)) throw new ProviderError("openai", "bad_request", 400)
    await (step === undefined || this.ignoresAbort ? step : unlessAborted(step, signal))
    return texts.map((text) => wordVector(text, this.model?.dimensions ?? WORD_MODEL.dimensions))
  }

  stream(): AsyncIterable<LlmEvent> {
    throw new Error("these tests call no language model")
  }
}

/** Waits for `wait`, or fails as the model runner tells a caller whose signal aborted while the provider was working. */
function unlessAborted(wait: Promise<unknown>, signal: AbortSignal | undefined): Promise<unknown> {
  return new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new ProviderError("openai", "cancelled")), { once: true })
    void wait.then(resolve, reject)
  })
}

/** The vector the shared word-hash embedder gives a text, at the size of the tests' embedding model unless another is asked for. */
export function wordVector(text: string, dimensions: number = WORD_MODEL.dimensions): Float32Array {
  return hashEmbedding(text, dimensions)
}

/** A vector scaled to unit length. */
export function unit(vector: Float32Array): Float32Array {
  const length = Math.hypot(...vector)
  return vector.map((value) => value / length)
}

/**
 * Opens a bench with one connected account in it, as `openBench` does, but with the vector extension loaded unless
 * `vecExtensionPath` is null; the database is closed and its folder removed when the test finishes.
 */
export function openVectorBench(options: { clock?: FakeClock; vecExtensionPath?: null } = {}): Bench {
  const clock = options.clock ?? new FakeClock(START)
  const db = closing(
    openStore({ paths: ownTempHome().paths, clock, logger: new MemoryLogger(), vecExtensionPath: options.vecExtensionPath })
  )
  connect(db, ACCOUNT)
  return { db, clock, random: seededRandom(1), logger: new MemoryLogger() }
}

/** The index of the tests' embedding model in a bench that has the vector extension. */
export function wordIndex(db: Db, model: EmbeddingModel = WORD_MODEL): VectorIndex {
  const index = ensureVectorIndex(db, model, at(0))
  if (index === undefined) throw new Error("the bench has no vector extension, so it has no index")
  return index
}

/**
 * A made-up chunk that is a unit by itself, named and titled after its text's first word unless told otherwise. Its text
 * hash is of what it is embedded as, the title it is made with and its text, as derivation's is.
 */
export function chunkOf(text: string, rest: Partial<ChunkRow> = {}): ChunkRow {
  const name = rest.id ?? text.split(" ")[0] ?? ""
  return {
    id: name,
    accountId: ACCOUNT,
    source: "gdrive",
    unitKey: `doc:${name}`,
    ordinal: 0,
    unitKind: "document",
    title: name,
    text,
    spans: [],
    textHash: createHash("sha256")
      .update(`${rest.title ?? name}\n${text}`)
      .digest("hex"),
    metaHash: "made-up-meta-hash",
    url: null,
    ts: at(0),
    visibility: "public",
    derivationId: "made-up-derivation",
    titleObjectId: null,
    ...rest
  }
}

/** The row a chunk lies in. */
export function rowidOf(db: Db, chunkId: string): number {
  const row = db.get<{ rowid: number }>("SELECT rowid FROM chunk WHERE id = ?", chunkId)
  if (row === undefined) throw new Error(`no chunk has the id ${chunkId}`)
  return row.rowid
}

/** Stores a chunk and gives it the vector, in the index: the vector of its title and text unless another is given. */
export function embedded(db: Db, index: VectorIndex, chunk: ChunkRow, vector?: Float32Array): number {
  writeChunk(db, chunk)
  queueUnit(db, index, chunk, at(0))
  const chunkRowid = rowidOf(db, chunk.id)
  const written = writeVectors(
    db,
    index,
    [{ chunkRowid, textHash: chunk.textHash, vector: vector ?? wordVector(`${chunk.title}\n${chunk.text}`, index.dimensions) }],
    at(0)
  )
  if (written !== 1) throw new Error(`the vector of the chunk ${chunk.id} was not stored`)
  return chunkRowid
}

interface StoredVector {
  rowid: number
  source: string
  /** The chunk's time as the index keeps it: its digits, read as text because the number is too great for a JavaScript number. */
  ts: string
}

/** What the index's scanned table holds, in the order of its rows. */
export function storedVectors(db: Db, index: VectorIndex): StoredVector[] {
  return db.all<StoredVector>(`SELECT rowid, source, CAST(ts AS TEXT) AS ts FROM ${index.name} ORDER BY rowid`)
}

/** The rows of the table that holds the index's whole vectors. */
export function fullVectorRows(db: Db, index: VectorIndex): number[] {
  return db.all<{ rowid: number }>(`SELECT rowid FROM ${index.name}_full ORDER BY rowid`).map((row) => row.rowid)
}

interface Embedded {
  chunkRowid: number
  indexName: string
  textHash: string
  embeddedAt: string
}

/** The note of which chunks have a vector in which index. */
export function embeddings(db: Db): Embedded[] {
  return db.all<Embedded>(
    `SELECT chunk_rowid AS chunkRowid, index_name AS indexName, text_hash AS textHash, embedded_at AS embeddedAt
     FROM chunk_embedding ORDER BY index_name, chunk_rowid`
  )
}

interface Queued {
  chunkRowid: number
  indexName: string
  textHash: string
  attempts: number
  nextAt: string
  lastError: string | null
}

/** The chunks that wait for a vector, in the order they were queued. */
export function queued(db: Db): Queued[] {
  return db.all<Queued>(
    `SELECT chunk_rowid AS chunkRowid, index_name AS indexName, text_hash AS textHash, attempts, next_at AS nextAt, last_error AS lastError
     FROM embed_queue ORDER BY rowid`
  )
}

/**
 * Gives a stored chunk a reading whose notes are these sentences, each the sentence of a statement of its own, and, given an index, a
 * vector for each note: the vector of its sentence unless the test gives another. Returns the notes' rows, in their order.
 */
export function readWith(
  db: Db,
  index: VectorIndex | undefined,
  chunk: ChunkRow,
  sentences: readonly string[],
  vectors: readonly Float32Array[] = []
): number[] {
  const chunkRowid = rowidOf(db, chunk.id)
  const notes = sentences.map((text, place) => ({ place, side: "says" as const, text, textHash: sha256(text) }))
  const reading = { chunkRowid, textHash: chunk.textHash, version: "find-1", model: "made-up-quoll-mini", outcome: "read" as const }
  if (!writeReading(db, { ...reading, notes, readAt: at(0) }, index)) throw new Error(`the reading of the chunk ${chunk.id} was not stored`)
  const rows = db
    .all<{ rowid: number }>("SELECT rowid FROM chunk_note WHERE chunk_rowid = ? ORDER BY place", chunkRowid)
    .map((note) => note.rowid)
  if (index === undefined) return rows
  const made = rows.map((noteRowid, place) => {
    const text = sentences[place] ?? ""
    return { noteRowid, textHash: sha256(text), vector: vectors[place] ?? wordVector(text, index.dimensions) }
  })
  if (writeNoteVectors(db, index, made, at(0)) !== rows.length) throw new Error(`the notes of the chunk ${chunk.id} have no vectors`)
  return rows
}

/** The rows of the notes whose vectors the index's scanned table of notes holds, and of its whole vectors, in their order. */
export function noteVectorRows(db: Db, index: VectorIndex): { scanned: number[]; whole: number[] } {
  const rowsOf = (table: string): number[] => db.all<{ rowid: number }>(`SELECT rowid FROM ${table} ORDER BY rowid`).map((row) => row.rowid)
  return { scanned: rowsOf(`${index.name}_notes`), whole: rowsOf(`${index.name}_notes_full`) }
}

/** The times the index's scanned table of notes keeps, by note, as text. */
export function noteVectorTimes(db: Db, index: VectorIndex): { rowid: number; ts: string }[] {
  return db.all<{ rowid: number; ts: string }>(`SELECT rowid, CAST(ts AS TEXT) AS ts FROM ${index.name}_notes ORDER BY rowid`)
}

/** How many rows each table of readings and notes holds. */
export function readingRows(db: Db): Record<string, number> {
  const tables = ["chunk_reading", "chunk_note", "note_queue", "note_embedding", "note_embed_queue"]
  return Object.fromEntries(tables.map((table) => [table, db.get<{ rows: number }>(`SELECT count(*) AS rows FROM ${table}`)?.rows ?? -1]))
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}
