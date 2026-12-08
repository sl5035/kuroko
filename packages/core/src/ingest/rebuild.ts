import { ITEM_KINDS } from "../connectors/contract"
import { refoldKey } from "../ledger/facts"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { chunkedUnits, type UnitRef } from "../store/chunks"
import type { FactKey } from "../store/claims"
import type { Db } from "../store/database"
import { livePlacements, objectsOfKinds, type LivePlacement, type ObjectRef } from "../store/events"
import { timelineKeys, type KeyWrite } from "../store/facts"
import { deriveUnit, type DeriveSeams } from "./derive"
import { failureCode, isoTime } from "./encoding"
import { rereadItemFacts, type ItemReread } from "./facts"
import { hasUnit, unitKeyOf } from "./units"

export interface RebuildResult {
  /** Units cut again: those the account's live objects belong to. */
  units: number
  /** Chunks those units were cut into, which is what the account holds once every unit is done. */
  chunks: number
  /** Units that could not be derived; each keeps the chunks it had. */
  failed: number
}

/** What a rebuild is handed: what derivation is, and a log. With `models`, a chunk that is left without its vector is queued for one. */
export type RebuildSeams = DeriveSeams & { logger: Logger }

/** What a rebuild of the fact timeline read, found and wrote. */
export interface TimelineRebuild {
  /** Issues and pull requests whose own record was read again: of every account but one on its way out, live or not. */
  items: number
  /** Of them, those whose stored claims were not what the log gives, which were replaced. */
  itemsReplaced: number
  /** Items not read because a reading of each waited in the queue, which was left to read it: no sign of a defect. */
  itemsOwed: number
  /** Keys whose believed versions changed when the claims of the items replaced were folded. */
  keysChangedByItems: number
  /** Keys folded again from their claims. */
  keys: number
  /** Of them, those whose believed versions, or the claims each rests on, were not what the fold gives, which were written again. */
  keysRewritten: number
  /** What writing them again took: versions retracted, versions stored, and versions kept whose evidence was linked again. */
  versionsRetracted: number
  versionsInserted: number
  versionsRelinked: number
  /** Items and keys that could not be read or folded: each keeps what it had, and the log names the error. */
  failed: number
}

/** What a rebuild of the timeline is handed: no model, since what a model read is a stored input, folded and never read again. */
export interface TimelineRebuildSeams {
  db: Db
  clock: Clock
  logger: Logger
  /** Told the ids of the subjects whose facts an item or a key changed, once it is stored; never of none. */
  onFactsChanged?(subjectIds: string[]): void
}

/** How many rows of a listing a rebuild reads before it gives the event loop its turn. */
export const REBUILD_PAGE_SIZE = 200

/**
 * Cuts an account's chunks again from the log: each chunk of a unit that holds a live object is written anew, whatever it held, and
 * the others go. They are replaced in place, a unit at a time; building new tables beside the old and swapping is a later refinement.
 */
export async function rebuildChunks(seams: RebuildSeams, accountId: string): Promise<RebuildResult> {
  const { db, clock, logger } = seams
  const startedAt = clock.monotonic()
  const result = { units: 0, chunks: 0, failed: 0 }
  const live = new Set<string>()
  for await (const placed of pages<LivePlacement>(clock, (after) => livePlacements(db, { accountId, after, limit: REBUILD_PAGE_SIZE }))) {
    if (!hasUnit(placed.kind)) continue
    const unit = { accountId, source: placed.source, unitKey: unitKeyOf(placed) }
    // A thread, a stretch of a channel or of a meeting is met once for each of its members, and cut once.
    if (live.has(nameOf(unit))) continue
    live.add(nameOf(unit))
    const written = rewrite(seams, unit)
    if (written === undefined) result.failed += 1
    else result.units += 1
    result.chunks += written ?? 0
    // One unit, then the event loop gets its turn: live work never waits for more than a single unit of a rebuild.
    await clock.turn()
  }
  for await (const unit of pages<UnitRef>(clock, (after) => chunkedUnits(db, { accountId, after, limit: REBUILD_PAGE_SIZE }))) {
    if (live.has(nameOf(unit))) continue
    // No live object was found in this unit, so deriving it deletes its chunks, unless one has joined it since.
    if (rewrite(seams, unit) === undefined) result.failed += 1
    await clock.turn()
  }
  logger.info("ingest", "index_rebuilt", { accountId, ...result, durationMs: Math.round(clock.monotonic() - startedAt) })
  return result
}

/** Derives a unit with every chunk written anew, and returns how many that was, or undefined when the unit could not be derived. */
function rewrite(seams: RebuildSeams, unit: UnitRef): number | undefined {
  try {
    return deriveUnit(seams, unit, { rewrite: true }).written
  } catch (err) {
    // The isolation boundary: a unit that cannot be derived is logged by the name of its error, and the rest is still rebuilt.
    seams.logger.warn("ingest", "rebuild_unit_failed", { accountId: unit.accountId, error: failureCode(err) })
    return undefined
  }
}

/**
 * Reads every issue's and pull request's record again from the log, then folds every key of the timeline again, a page of
 * `REBUILD_PAGE_SIZE` at a time with a turn of the event loop after each item and each key, and writes only what differs.
 */
export async function rebuildTimeline(seams: TimelineRebuildSeams): Promise<TimelineRebuild> {
  const { db, clock, logger } = seams
  const startedAt = clock.monotonic()
  const counts: TimelineRebuild = {
    items: 0,
    itemsReplaced: 0,
    itemsOwed: 0,
    keysChangedByItems: 0,
    keys: 0,
    keysRewritten: 0,
    versionsRetracted: 0,
    versionsInserted: 0,
    versionsRelinked: 0,
    failed: 0
  }
  for await (const item of pages<ObjectRef>(clock, (after) => objectsOfKinds(db, ITEM_KINDS, { after, limit: REBUILD_PAGE_SIZE }))) {
    readItemAgain(seams, item, counts)
    // One item, then the event loop gets its turn: live work never waits for more than a single item of a rebuild.
    await clock.turn()
  }
  // The items first: a key that reading an item anew changed is then found as it was folded, and counted once, as the item's.
  for await (const key of pages<FactKey>(clock, (after) => timelineKeys(db, { after, limit: REBUILD_PAGE_SIZE }))) {
    foldKeyAgain(seams, key, counts)
    await clock.turn()
  }
  logger.info("ingest", "timeline_rebuilt", { ...counts, durationMs: Math.round(clock.monotonic() - startedAt) })
  return counts
}

/** Reads an item's record again and counts what that found; one that cannot be read keeps what it had, and its error is logged. */
function readItemAgain(seams: TimelineRebuildSeams, item: ObjectRef, counts: TimelineRebuild): void {
  let found: ItemReread | undefined
  try {
    found = rereadItemFacts(seams, item)
  } catch (err) {
    // The isolation boundary: an item that cannot be read is logged by the name of its error, and the rest is still read.
    seams.logger.warn("ingest", "timeline_rebuild_failed", { accountId: item.accountId, error: failureCode(err) })
    counts.failed += 1
    return
  }
  // Nothing is counted of what was not read: an item of an account on its way out, or an object no longer an item.
  if (found === undefined) return
  if (found.found === "owed") {
    counts.itemsOwed += 1
    return
  }
  counts.items += 1
  if (found.found === "same") return
  counts.itemsReplaced += 1
  counts.keysChangedByItems += found.changed.length
  tell(seams, found.changed)
}

/** Folds a key again and counts what writing it took; one that cannot be folded keeps what it had, and its error is logged. */
function foldKeyAgain(seams: TimelineRebuildSeams, key: FactKey, counts: TimelineRebuild): void {
  let write: KeyWrite | undefined
  try {
    write = refoldKey(seams.db, key, isoTime(seams.clock.now()))
  } catch (err) {
    // The isolation boundary, as for an item, and never with the key's predicate: one that is not in the table of predicates fails
    // here, and a model's reply can have named it.
    seams.logger.warn("ingest", "timeline_rebuild_failed", { error: failureCode(err) })
    counts.failed += 1
    return
  }
  // Nothing is counted of a subject that is gone, or that an account on its way out holds: it is folded no more.
  if (write === undefined) return
  counts.keys += 1
  const { retracted, inserted, relinked } = write
  if (retracted + inserted + relinked === 0) return
  counts.keysRewritten += 1
  counts.versionsRetracted += retracted
  counts.versionsInserted += inserted
  counts.versionsRelinked += relinked
  // Counted, and named by its predicate alone, which passed the rules: what was said of the subject stays out of the log.
  seams.logger.warn("ingest", "timeline_key_differs", { predicate: key.predicate, retracted, inserted, relinked })
  // Evidence linked again changes no value and no time that a client read.
  if (retracted + inserted > 0) tell(seams, [key])
}

/** Tells whoever listens which subjects' facts changed, each once, and nobody when none did. */
function tell({ onFactsChanged }: TimelineRebuildSeams, changed: readonly FactKey[]): void {
  const subjectIds = [...new Set(changed.map((key) => key.subjectId))]
  if (subjectIds.length > 0) onFactsChanged?.(subjectIds)
}

/** A listing read a page at a time, each page beginning after the last row of the one before, with a turn of the event loop between two. */
async function* pages<T>(clock: Clock, read: (after: T | undefined) => T[]): AsyncGenerator<T> {
  for (let page = read(undefined); page.length > 0; page = read(page.at(-1))) {
    yield* page
    await clock.turn()
  }
}

function nameOf({ source, unitKey }: UnitRef): string {
  return JSON.stringify([source, unitKey])
}
