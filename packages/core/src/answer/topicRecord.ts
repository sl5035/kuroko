import { cutFromLive, versionChunks, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { readEntity } from "../store/entities"
import { readHead, versionVisibilities, type ObjectRef, type Visibility } from "../store/events"
import { factEvidence, subjectFacts, type DatedFact, type FactEvidence } from "../store/facts"
import type { DatedLine, TopicRecord } from "./evidence"

// No direct message is read, yet a record that held one's words would say so before it said private or public.
const NARROWEST_FIRST: readonly Visibility[] = ["dm", "private", "public"]

/**
 * The record of a topic's decision, or undefined where none is to join a pack: its decisions, then each proposal still open. With
 * `proposals` false it gives none while one is open.
 */
export function topicRecord(db: Db, topicId: string, { proposals = true }: { proposals?: boolean } = {}): TopicRecord | undefined {
  const topic = readEntity(db, topicId)
  if (topic?.type !== "topic" || topic.label === "") return undefined
  const facts = subjectFacts(db, topicId).filter(({ predicate }) => predicate === "decision")
  // A proposal or a dispute still open is a later word that nothing written took up: it follows the decisions, oldest first.
  const open = facts.filter(({ status, validTo }) => status !== "asserted" && validTo === null).reverse()
  if (!proposals && open.length > 0) return undefined
  const [latest, ...alongside] = facts.filter(({ status, validTo }) => status === "asserted" && validTo === null)
  if (alongside.length > 0) return undefined
  const replaced = facts.find(({ status, closedBy }) => status === "asserted" && closedBy === latest?.episodeId)
  const decisions = [replaced, latest].flatMap((stretch) => stretch ?? [])
  const stretches = [...decisions, ...open]
  const said = stretches.flatMap((stretch) => {
    const claims = factEvidence(db, stretch.episodeId)
    const basis = claims.find(({ role }) => role === "basis")
    return basis === undefined ? [] : [{ stretch, claims, basis }]
  })
  // Cited where the latest decision was written, or, where none was, where the latest proposal was made.
  const cited = said.at(decisions.length > 0 ? decisions.length - 1 : -1)
  if (said.length !== stretches.length || cited === undefined) return undefined
  const chunk = statingChunk(db, cited.basis, cited.stretch.valueText)
  if (chunk === undefined || !cutFromLive(db, chunk)) return undefined
  const claims = said.flatMap((each) => each.claims)
  // A claim of a version its source has since hidden or replaced waits to be read again: the source no longer says it.
  if (!claims.every((claim) => readHead(db, claim)?.latestSeq === claim.eventSeq)) return undefined
  const visibility = narrowest(db, claims)
  if (visibility === undefined) return undefined
  return {
    chunk,
    lines: said.map(({ stretch, basis }) =>
      stretch.status === "asserted" ? decisionLine(stretch, basis.source) : proposalLine(stretch, basis)
    ),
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
  return { text: `decision (${source}), written ${written}, ${until}: ${oneLine(valueText)}`, at: written, ownTime: true }
}

/**
 * A proposal as a line of the record, worded so that nobody takes it for a decision: where it was read, whether it was decided aloud,
 * said or written, its day, that nothing written took it up, and its own words.
 */
export function proposalLine(
  { valueText, validFrom, basis }: DatedFact,
  { source, speechAct }: Pick<FactEvidence, "source" | "speechAct">
): DatedLine {
  const day = dayOf(validFrom)
  const spoken = `${speechAct === "decides" ? "decided aloud" : "said"} in a meeting on ${day}, not written down yet`
  const how = basis === "said" ? spoken : `written ${day}, not taken as the decision`
  // No value began to hold that day, so no line of an answer is taken as replaced by this one.
  return { text: `proposal (${source}), ${how}: ${oneLine(valueText)}`, at: day, ownTime: false }
}

// A record's lines are told apart by its line breaks, and a quote of a message can hold one.
function oneLine(words: string): string {
  return words.replace(/\s+/g, " ").trim()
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
