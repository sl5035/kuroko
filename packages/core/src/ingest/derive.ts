import { z } from "zod"
import { PAYLOAD_SCHEMAS } from "../connectors/contract"
import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Random } from "../platform/random"
import { isBeingRemoved } from "../store/accounts"
import { deleteChunksFrom, unitChunkHashes, writeChunk, writeChunkSpans, type ChunkHashes, type UnitRef } from "../store/chunks"
import type { Db } from "../store/database"
import {
  liveMessagesCreated,
  liveName,
  liveObject,
  liveThread,
  liveTranscriptLines,
  type LiveMember,
  type ObjectName
} from "../store/events"
import { queueUnitForNotes } from "../store/notes"
import { queueUnit } from "../store/vectors"
import { CHUNKER_VERSION, chunkUnit } from "./chunker"
import { embeddingText, vectorIndexInUse } from "./embed"
import { isoTime, sha256 } from "./encoding"
import { enqueue, type JobHandlers } from "./jobs"
import { NOTE_VERSION, readingDue } from "./notes"
import {
  buildUnit,
  hasUnit,
  isMessageUnitKey,
  parseUnitKey,
  unitKeyOf,
  type Member,
  type Unit,
  type UnitKind,
  type UnitSelector
} from "./units"

/** The kind of the jobs that derive a unit. */
export const DERIVE_JOB = "derive"

export interface DeriveOptions {
  /** Writes every chunk, also one whose hashes say it is what it was: for a rebuild, which takes no stored chunk at its word. */
  rewrite?: boolean
}

/** What derivation is handed. With `models`, a chunk whose title or text changed is queued for the embedding model in use. */
export interface DeriveSeams {
  db: Db
  clock: Clock
  models?: Pick<ModelRunner, "embedding">
  /**
   * Told, inside the cut's transaction, of each unit a cut wrote or deleted a chunk of, with its kind, and of each unit it finds with no
   * live member, with undefined, whatever it deleted: an absence takes such a unit's chunks before its cut.
   */
  onCut?(unit: UnitRef, kind: UnitKind | undefined): void
  /** Whether a loaded workspace's chunks are queued to be read for search, as an evaluation asks; those the core always reads are. */
  readLoadedWorkspaces?: boolean
}

export interface DeriveResult {
  /** Chunks stored because they are new or say something else than before. */
  written: number
  /** Chunks removed because the unit is shorter than it was, or gone. */
  deleted: number
  /** Chunks whose text and metadata are what they were: at most the note of their versions, or of what their title names, was renewed. */
  unchanged: number
}

// A unit of messages is derived once it has been quiet for this long, so a burst of replies becomes one derivation.
const QUIET_MS = 10_000
// A unit that never goes quiet is derived once it has waited this long, so that what was said in it can still be found.
const LONGEST_WAIT_MS = 60_000

const UNIT_REF_SCHEMA = z.strictObject({ accountId: z.string(), source: z.string(), unitKey: z.string() })

/**
 * Queues a unit for derivation: due at once, or for a thread or a stretch of a channel after its quiet period. A unit that lost a
 * member to a removal has no quiet period: what else its deleted chunks held is in no search until it is cut again.
 */
export function enqueueDerivation(
  seams: { db: Db; clock: Clock; random: Random },
  { accountId, source, unitKey }: UnitRef,
  { removal }: { removal: boolean }
): void {
  const whenQuiet = !removal && isMessageUnitKey(unitKey)
  enqueue(seams, {
    kind: DERIVE_JOB,
    key: JSON.stringify([accountId, source, unitKey]),
    payload: { accountId, source, unitKey },
    ...(whenQuiet ? { delayMs: QUIET_MS, maxWaitMs: LONGEST_WAIT_MS } : {})
  })
}

/** What a job runner needs to derive the units that were queued. */
export function derivationHandlers(seams: DeriveSeams): JobHandlers {
  return {
    [DERIVE_JOB]: (payload) => {
      deriveUnit(seams, UNIT_REF_SCHEMA.parse(payload))
    }
  }
}

/**
 * Makes a unit's chunks say what its live members say now, and name the versions they say it in. Unless told to rewrite, it
 * writes a chunk only when its text or metadata changed, so running it again changes nothing. A unit with no live member loses its chunks.
 */
export function deriveUnit(seams: DeriveSeams, ref: UnitRef, { rewrite = false }: DeriveOptions = {}): DeriveResult {
  const { db, clock, models, onCut } = seams
  return db.transaction(() => {
    // An account on its way out is cut no more: the chunks it still has go with it, and one written now would have to go too.
    if (isBeingRemoved(db, ref.accountId)) return { written: 0, deleted: 0, unchanged: 0 }
    const members = unitMembers(db, ref)
    const parent = unitParent(db, ref, members)
    const unit = buildUnit({ key: ref.unitKey, source: ref.source, members, parent })
    if (unit === undefined) {
      const deleted = deleteChunksFrom(db, ref, 0)
      onCut?.(ref, undefined)
      return { written: 0, deleted, unchanged: 0 }
    }
    const eventIds = members.map((member) => member.eventId).concat(parent?.eventId ?? [])
    const derivationId = sha256(JSON.stringify([CHUNKER_VERSION, ...eventIds.toSorted()]))
    const result = storeChunks(db, ref, unit, derivationId, rewrite ? [] : unitChunkHashes(db, ref))
    // A chunk written with another title or text has lost its vector: it is queued for one of what it says now.
    const index = result.written === 0 || models === undefined ? undefined : vectorIndexInUse({ db, clock, models })
    if (index !== undefined) queueUnit(db, index, ref, isoTime(clock.now()))
    // And it has lost its reading: it is queued to be read as it is now.
    if (result.written > 0) {
      queueUnitForNotes(db, ref, readingDue(clock), { loadedWorkspaces: seams.readLoadedWorkspaces === true }, NOTE_VERSION)
    }
    if (result.written + result.deleted > 0) onCut?.(ref, unit.kind)
    return result
  })
}

/** Stores a unit's chunks, leaving as it is each one whose hashes among `known` say it already holds what it would be given. */
function storeChunks(db: Db, ref: UnitRef, unit: Unit, derivationId: string, known: ChunkHashes[]): DeriveResult {
  const stored = new Map(known.map((hashes) => [hashes.ordinal, hashes]))
  const chunks = chunkUnit(unit)
  const { kind: unitKind, titleObjectId, url, visibility } = unit
  let written = 0
  for (const chunk of chunks) {
    // Of what the chunk is embedded as, and not of its text alone: a vector made under another title is not the chunk's.
    const textHash = sha256(embeddingText(chunk))
    const metaHash = sha256(JSON.stringify([chunk.title, url, chunk.ts, visibility]))
    const before = stored.get(chunk.ordinal)
    if (before?.textHash === textHash && before.metaHash === metaHash) {
      // The same words from a newer version, or under a title taken from another object that says the same: the chunk stays,
      // and only says anew which versions it was cut from and what its title names.
      if (before.spansJson !== JSON.stringify(chunk.spans) || before.titleObjectId !== titleObjectId) {
        writeChunkSpans(db, ref, chunk.ordinal, { spans: chunk.spans, titleObjectId, derivationId })
      }
      continue
    }
    const id = sha256(JSON.stringify([ref.accountId, ref.source, ref.unitKey, chunk.ordinal]))
    writeChunk(db, { ...ref, ...chunk, id, unitKind, titleObjectId, url, visibility, textHash, metaHash, derivationId })
    written += 1
  }
  return { written, deleted: deleteChunksFrom(db, ref, chunks.length), unchanged: chunks.length - written }
}

/** The live objects whose unit is this one: the store finds the candidates, and the unit rules decide. */
export function unitMembers(db: Db, ref: UnitRef): Member[] {
  return candidates(db, ref, parseUnitKey(ref.unitKey))
    .filter((row) => hasUnit(row.kind) && unitKeyOf(row) === ref.unitKey)
    .map(toMember)
}

function candidates(db: Db, { accountId, source }: UnitRef, selector: UnitSelector): LiveMember[] {
  switch (selector.type) {
    case "thread":
      return liveThread(db, { accountId, source, objectId: selector.rootId })
    case "window":
      return liveMessagesCreated(db, { accountId, source, containerId: selector.containerId, from: selector.from, before: selector.before })
    case "meeting":
      return liveTranscriptLines(db, {
        accountId,
        source,
        meetingId: selector.meetingId,
        fromSeq: selector.fromSeq,
        beforeSeq: selector.beforeSeq
      })
    case "object":
    case "doc": {
      const row = liveObject(db, { accountId, source, objectId: selector.objectId })
      return row === undefined ? [] : [row]
    }
  }
}

/** What a comment's unit was made on, by its live version's id, key and title; undefined for every other unit, and while it is not live. */
export function unitParent(db: Db, { accountId, source }: UnitRef, members: readonly Member[]): ObjectName | undefined {
  const [only] = members
  return only?.kind === "comment" ? liveName(db, { accountId, source, objectId: only.payload.parentId }) : undefined
}

/** Reads a stored version back as its kind's content; the log holds what the schema allowed when the event was appended. */
function toMember(row: LiveMember): Member {
  const { objectId, eventId, eventSeq, occurredAt, visibility } = row
  const version = { objectId, eventId, eventSeq, occurredAt, visibility }
  const payload: unknown = JSON.parse(row.payloadJson)
  switch (row.kind) {
    case "message":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.message.parse(payload) }
    case "issue":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.issue.parse(payload) }
    case "pull_request":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.pull_request.parse(payload) }
    case "comment":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.comment.parse(payload) }
    case "document":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.document.parse(payload) }
    case "transcript_segment":
      return { ...version, kind: row.kind, payload: PAYLOAD_SCHEMAS.transcript_segment.parse(payload) }
    default:
      throw new KurokoError(`a live object has the kind ${row.kind}, which this build cannot read`)
  }
}
