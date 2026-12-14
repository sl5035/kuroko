import type { RetrievedChunk } from "../index/types"
import { cutFromLive, readChunk, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { lineTimes, type LineTimes } from "../store/documentLines"
import { excerptBlock, excerptOf, shortestBlock, wrapExcerpts, type EvidencePack, type Excerpt } from "./evidence"

/** The most characters the excerpts of an answer's search take together: each label line, text and the blank line after it. */
export const EVIDENCE_BUDGET = 12_000
/** The most hits of a search whose chunks are read for the excerpts: more than the budget takes, as one too long is passed over. */
export const MOST_OPENED = 100

/** The excerpts a search's hits fill the budget with, and what the filling read and dropped. */
export interface Fill {
  pack: EvidencePack
  /** How many hits' chunks were read. */
  opened: number
  /** Of those, how many were gone or cut from a version that is no longer live: none of them is shown. */
  stale: number
  /** How many characters of the budget the excerpts took. */
  used: number
}

const BETWEEN_EXCERPTS = "\n\n".length

/**
 * Fills the budget with the chunks of the hits, in their order: each next one is taken whose block, its lines' days included, and
 * the blank line after it still fit what is left. One too long is passed over, never cut, and one that changed is dropped. No more
 * hits are read once what is left is less than any excerpt can take.
 */
export function fillEvidence(db: Db, hits: readonly Pick<RetrievedChunk, "chunkId">[]): Fill {
  const excerpts: Excerpt[] = []
  let left = EVIDENCE_BUDGET
  let opened = 0
  let stale = 0
  for (const { chunkId } of hits.slice(0, MOST_OPENED)) {
    if (left < shortestBlock(excerpts.length + 1) + BETWEEN_EXCERPTS) break
    opened += 1
    const chunk = readChunk(db, chunkId)
    if (chunk === undefined || !cutFromLive(db, chunk)) {
      stale += 1
      continue
    }
    // With no limit of room, a chunk comes out whole: what fits is decided here, by the budget.
    const excerpt = excerptOf(chunk, excerpts.length + 1, Number.POSITIVE_INFINITY, { written: writtenOf(db, chunk) })
    const taken = excerpt === undefined ? Number.POSITIVE_INFINITY : excerptBlock(excerpt).length + BETWEEN_EXCERPTS
    if (excerpt === undefined || taken > left) continue
    excerpts.push(excerpt)
    left -= taken
  }
  return { pack: { excerpts, text: wrapExcerpts(excerpts) }, opened, stale, used: EVIDENCE_BUDGET - left }
}

/** Since when each line of a chunk of one document has stood in it; undefined for a chunk of anything else. */
export function writtenOf(db: Db, chunk: ChunkRow): LineTimes | undefined {
  const [objectId, ...others] = new Set(chunk.spans.map((span) => span.objectId))
  if (chunk.unitKind !== "document" || objectId === undefined || others.length > 0) return undefined
  return lineTimes(db, { accountId: chunk.accountId, source: chunk.source, objectId }, chunk.text.split("\n"))
}
