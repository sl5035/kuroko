import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import { chunkedUnits, type UnitRef } from "../store/chunks"
import { livePlacements, type LivePlacement } from "../store/events"
import { deriveUnit, type DeriveSeams } from "./derive"
import { failureCode } from "./encoding"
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
