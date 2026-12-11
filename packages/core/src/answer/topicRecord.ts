import { cutFromLive, versionChunks, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import { readHead, versionVisibilities, type ObjectRef, type Visibility } from "../store/events"
import { factEvidence, subjectFacts, type DatedFact, type FactEvidence } from "../store/facts"
import type { DatedLine, TopicRecord } from "./evidence"

// No direct message is read, yet a record that held one's words would say so before it said private or public.
const NARROWEST_FIRST: readonly Visibility[] = ["dm", "private", "public"]

/** The record of a topic's decision, or undefined where none is to join a pack. */
export function topicRecord(db: Db, topicId: string): TopicRecord | undefined {
  const topic = readEntity(db, topicId)
  if (topic?.type !== "topic" || topic.label === "") return undefined
  const facts = subjectFacts(db, topicId).filter(({ predicate }) => predicate === "decision")
  // While a proposal or a dispute is open, what was decided is not settled, and a record would say that it is.
  if (facts.some(({ status, validTo }) => status !== "asserted" && validTo === null)) return undefined
  const [latest, ...alongside] = facts.filter(({ status, validTo }) => status === "asserted" && validTo === null)
  if (latest === undefined || alongside.length > 0) return undefined
  const replaced = facts.find(({ status, closedBy }) => status === "asserted" && closedBy === latest.episodeId)
  const stretches = replaced === undefined ? [latest] : [replaced, latest]
  const said = stretches.flatMap((stretch) => {
    const claims = factEvidence(db, stretch.episodeId)
    const basis = claims.find(({ role }) => role === "basis")
    return basis === undefined ? [] : [{ stretch, claims, basis }]
  })
  const newest = said.at(-1)
  if (said.length !== stretches.length || newest === undefined) return undefined
  const chunk = statingChunk(db, newest.basis, newest.stretch.valueText)
  if (chunk === undefined || !cutFromLive(db, chunk)) return undefined
  const claims = said.flatMap((each) => each.claims)
  // A claim of a version its source has since hidden or replaced waits to be read again: the source no longer says it.
  if (!claims.every((claim) => readHead(db, claim)?.latestSeq === claim.eventSeq)) return undefined
  const visibility = narrowest(db, claims)
  if (visibility === undefined) return undefined
  return {
    chunk,
    lines: said.map(({ stretch, basis }) => decisionLine(stretch, basis.source)),
    topicId,
    objects: eachOnce(claims),
    visibility
  }
}

/** The first chunk cut from the version a decision was read from whose text of that version holds the decision's words whole. */
function statingChunk(db: Db, { accountId, source, objectId, eventSeq }: FactEvidence, words: string): ChunkRow | undefined {
  // A span counts from the chunk's text and a quote from its version's, so a chunk is held to the decision by its words alone.
  return versionChunks(db, { accountId, source, objectId, eventSeq }).find((chunk) =>
    chunk.spans.some(
      (span) => span.objectId === objectId && span.eventSeq === eventSeq && chunk.text.slice(span.start, span.end).includes(words)
    )
  )
}

/** A decision as a line of the record: where it was read, the day it was written, and its own words. */
export function decisionLine({ valueText, validFrom, validTo }: DatedFact, source: string): DatedLine {
  const written = dayOf(validFrom)
  const until = validTo === null ? "the latest read" : `replaced on ${dayOf(validTo)}`
  // A record's lines are told apart by its line breaks, and a quote of a message can hold one.
  return {
    text: `decision (${source}), written ${written}, ${until}: ${valueText.replace(/\s+/g, " ").trim()}`,
    at: written,
    ownTime: true
  }
}

/** The narrowest visibility of the versions the claims were read from, read without their content; undefined where the log lacks one. */
function narrowest(db: Db, claims: readonly FactEvidence[]): Visibility | undefined {
  const seqs = claims.map(({ eventSeq }) => eventSeq)
  const visibilities = versionVisibilities(db, seqs)
  const seen = seqs.map((seq) => visibilities.get(seq))
  return seen.includes(undefined) ? undefined : NARROWEST_FIRST.find((visibility) => seen.includes(visibility))
}

/** The objects the claims were read from, each once, in the order of the claims. */
function eachOnce(claims: readonly FactEvidence[]): ObjectRef[] {
  const objects = new Map<string, ObjectRef>()
  for (const { accountId, source, objectId } of claims)
    objects.set(JSON.stringify([accountId, source, objectId]), { accountId, source, objectId })
  return [...objects.values()]
}

function dayOf(time: string): string {
  return time.slice(0, 10)
}
