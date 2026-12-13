import type { ClaimVerdict } from "../../src/answer/claimCheck"
import { createAnswerEngine, type AnswerEngine, type AnswerEvent, type AnswerSink, type FollowUpSeams } from "../../src/answer/engine"
import type { BringUpToDate, RecordSeams } from "../../src/answer/entityRoute"
import type { DatedLine } from "../../src/answer/evidence"
import type { EventTimes } from "../../src/answer/segments"
import { personRef, type PayloadOf, type SourceEvent } from "../../src/connectors/contract"
import type { EmbedQueries, QueryVector, Rank, Retrieval, RetrievalLeg, RetrieveInput } from "../../src/index/types"
import { bringFactsUpToDate } from "../../src/ingest/facts"
import type { MeetingBrief } from "../../src/ledger/brief"
import { recomputeKey } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { TIERS } from "../../src/ledger/predicates"
import {
  ProviderError,
  type LlmEvent,
  type LlmReplay,
  type LlmToolCall,
  type LlmUsage,
  type ModelRunner,
  type RoleRequest
} from "../../src/models/types"
import type { ChunkRow } from "../../src/store/chunks"
import { insertClaim, objectClaims } from "../../src/store/claims"
import type { Db } from "../../src/store/database"
import { readHead, storedVersion, type ObjectRef } from "../../src/store/events"
import type { DatedFact } from "../../src/store/facts"
import { keepQuestions } from "../../src/store/topics"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, at, deriveQueued, document, issue, message, openBench, type Bench } from "../ingest/support"

/** 2026-12-04T15:00:00.000Z: the moment every question here is asked at. */
export const NOW = Date.UTC(2026, 11, 4, 15)

export const QUESTION = "Who owns the billing migration now?"

export const OWNER_TITLE = "ENG-101 Migrate billing to the new ledger service"
export const KICKOFF_TITLE = "#billing-migration, 2026-10-10 09:00"
export const DESIGN_TITLE = "Billing migration design"

/** The issue of a made-up billing migration: Theo Brandt has it since 2026-10-10, when Maya Okafor handed it over. */
export const OWNER_ISSUE = issue(
  "issue-101",
  {
    key: "ENG-101",
    title: "Migrate billing to the new ledger service",
    text: "Move invoice and payment writes onto the ledger service.",
    fields: { status: "In Review", assignee: "Theo Brandt", dueDate: "2026-11-21" },
    changes: [{ field: "assignee", from: "Maya Okafor", to: "Theo Brandt", at: "2026-10-10T10:05:00.000Z", actorRef: null }]
  },
  { occurredAt: "2026-11-03T16:20:00.000Z" }
)

export const KICKOFF_MESSAGE = message("m-kickoff", {
  authorName: "Jonas Reiter",
  containerId: "C-billing",
  containerName: "billing-migration",
  text: "Kicking off the billing migration. Maya Okafor is leading it."
})

export const DESIGN_DOCUMENT = document("doc-design", {
  title: "Billing migration design",
  text: "Dual-write runs for two weeks before the cutover.\nThe cap on webhook retries is 3."
})

const USAGE = { inputTokens: 900, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 40 }
/** How the legs of the stand-in's search end unless a test says otherwise. */
export const ALL_LEGS_OK: Retrieval["legs"] = { exact: "ok", keyword: "ok", vector: "ok" }

/** A bench at the moment the questions are asked, holding the chunks of the three made-up sources above. */
export async function seededBench(): Promise<Bench> {
  const bench = openBench(new FakeClock(NOW))
  append(bench, [OWNER_ISSUE, KICKOFF_MESSAGE, DESIGN_DOCUMENT])
  await deriveQueued(bench)
  return bench
}

/** A plain question about the made-up ticket below, which its record answers. */
export const TRACKED_QUESTION = "Who owns ENG-142?"
export const TRACKED_TITLE = "ENG-142 Rotate the signing keys"
/** The line code composes from the ticket's record to answer that question. */
export const TRACKED_LINE = "Theo Brandt owns ENG-142 (since 2026-12-01; was Maya Okafor)"

type TicketChange = PayloadOf<"issue">["changes"][number]

// The ids the ticket's tracker gives its two people.
const TRACKED_MAYA = personRef("linear", "u-maya")
const TRACKED_THEO = personRef("linear", "u-theo")

/**
 * The made-up ticket ENG-142 as its tracker had it at noon UTC of a day of December 2026, day 0 being 30 November: Maya
 * Okafor's until she handed it to Theo Brandt on the 1st, in review since the 3rd, each person and state with its id.
 */
export function trackedTicket(day: number, payload: Partial<PayloadOf<"issue">> = {}): SourceEvent {
  const handOver: TicketChange = {
    field: "assignee",
    from: "Maya Okafor",
    to: "Theo Brandt",
    at: "2026-12-01T10:05:00.000Z",
    actorRef: TRACKED_MAYA,
    fromRef: TRACKED_MAYA,
    toRef: TRACKED_THEO
  }
  const review: TicketChange = {
    field: "status",
    from: "In Progress",
    to: "In Review",
    at: "2026-12-03T09:00:00.000Z",
    actorRef: TRACKED_THEO,
    fromRef: "s-doing",
    toRef: "s-review",
    fromCategory: "started",
    toCategory: "started"
  }
  const handedOver = day >= 1
  const inReview = day >= 3
  const whole: Partial<PayloadOf<"issue">> = {
    createdAt: "2026-11-20T09:00:00.000Z",
    fields: { status: inReview ? "In Review" : "In Progress", assignee: handedOver ? "Theo Brandt" : "Maya Okafor", dueDate: "2026-12-18" },
    refs: { assignee: [handedOver ? TRACKED_THEO : TRACKED_MAYA], status: inReview ? "s-review" : "s-doing" },
    statusCategory: "started",
    changes: [...(handedOver ? [handOver] : []), ...(inReview ? [review] : [])],
    ...payload
  }
  return issue("issue-142", whole, { occurredAt: new Date(Date.UTC(2026, 11, day, 12)).toISOString() })
}

/**
 * A bench at the moment the questions are asked: the ticket as of days 0, 1 and 3 and the kick-off message, all cut into
 * chunks. No job has read the ticket's facts.
 */
export async function trackedBench(): Promise<Bench> {
  const bench = openBench(new FakeClock(NOW))
  append(bench, [trackedTicket(0), trackedTicket(1), trackedTicket(3), KICKOFF_MESSAGE])
  await deriveQueued(bench)
  return bench
}

/** What a core hands its engine to read the record with: a subject's facts brought up to date from the bench's own log. */
export function upToDateOn(bench: Bench): BringUpToDate {
  return (subjectId) => bringFactsUpToDate(bench, subjectId)
}

/**
 * Brings a subject up to date on the bench's own log once `ms` have passed on its clock, noting each subject it is asked for, in order;
 * given alone, as a core hands it to its engine, and in the seams a core hands a record's reading.
 */
export function upToDateAfter(bench: Bench, ms = 0): { seams: RecordSeams; bringUpToDate: BringUpToDate; broughtUpToDate: string[] } {
  const broughtUpToDate: string[] = []
  const upToDate = upToDateOn(bench)
  const bringUpToDate: BringUpToDate = (subjectId) => {
    broughtUpToDate.push(subjectId)
    bench.clock.advance(ms)
    upToDate(subjectId)
  }
  return { seams: { db: bench.db, bringUpToDate }, bringUpToDate, broughtUpToDate }
}

/** What the ticket's record says once Maya Okafor has handed it to Theo Brandt and it is in review, each line with its day. */
export const TRACKED_RECORD: readonly DatedLine[] = [
  { text: "owner: Maya Okafor, from when it was made until 2026-12-01", at: "2026-11-20", ownTime: true },
  { text: "owner: Theo Brandt, from 2026-12-01, holds today", at: "2026-12-01", ownTime: true },
  { text: "status: In Progress, from when it was made until 2026-12-03", at: "2026-11-20", ownTime: true },
  { text: "status: In Review, from 2026-12-03, holds today", at: "2026-12-03", ownTime: true },
  { text: "due date: 2026-12-18, from when it was made, holds today", at: "2026-11-20", ownTime: true }
]

/** A message that names the ticket by its key. Its channel is not the kick-off's, posted the same minute: no window holds both. */
export const MENTION_MESSAGE = message("m-mention", {
  text: "Maya Okafor is rotating the signing keys before the audit, tracked in ENG-142."
})
export const MENTION_TITLE = "#launch, 2026-10-10 09:00"
/** A question that names no key, so the ticket's record does not answer it: it is searched for, and the search answers with the mention. */
export const ROTATION = "Who is rotating the signing keys?"
/** A line that only the ticket's record states: its owner now, and since when, and who had it before. */
export const RECORD_HEADLINE = "Theo Brandt is rotating the signing keys (since 2026-12-01; was Maya Okafor)"

/** The tracked ticket's bench with the message that names the ticket by its key, cut into a window of its own. */
export async function mentionBench(): Promise<Bench> {
  const bench = await trackedBench()
  append(bench, [MENTION_MESSAGE])
  await deriveQueued(bench)
  return bench
}

/** The tracked ticket, as an object of its tracker's account and as the subject of its facts. */
export const TRACKED_TICKET: ObjectRef = { accountId: ACCOUNT, source: "linear", objectId: "issue-142" }
export const TRACKED_SUBJECT = entityIdOf(TRACKED_TICKET)
/** What a model read from the messages below, written while Maya Okafor had the ticket: four days later she handed it on. */
export const STATED_OWNER = "Maya Okafor is rotating the signing keys"
const STATED_AT = "2026-11-25T09:00:00.000Z"
/** A message in a channel of its own that says who is rotating the keys and names the ticket by its key. */
export const STATING_MESSAGE = message("m-stating", {
  authorName: "Jonas Reiter",
  containerId: "C-keys",
  containerName: "keys",
  createdAt: STATED_AT,
  text: `${STATED_OWNER}, tracked in ENG-142.`
})
export const STATING_TITLE = "#keys, 2026-11-25 09:00"
/** The same words in a channel of its own again, naming no key. */
export const UNKEYED_MESSAGE = message("m-unkeyed", {
  authorName: "Jonas Reiter",
  containerId: "C-security",
  containerName: "security",
  createdAt: STATED_AT,
  text: `${STATED_OWNER}.`
})
export const UNKEYED_TITLE = "#security, 2026-11-25 09:00"

/**
 * The tracked ticket as of day 0 with its facts read, and a message whose owner of it a model read as extraction stores one; then the
 * ticket as of day 1, handed to Theo Brandt, cut with no facts read. `others` are cut beside the message, with nothing read from them.
 */
export async function statedBench(stating: SourceEvent = STATING_MESSAGE, others: readonly SourceEvent[] = []): Promise<Bench> {
  const bench = openBench(new FakeClock(NOW))
  append(bench, [trackedTicket(0)])
  await deriveQueued(bench)
  bringFactsUpToDate(bench, TRACKED_SUBJECT)
  append(bench, [stating, ...others])
  await deriveQueued(bench)
  stateOwner(bench, stating)
  append(bench, [trackedTicket(1)])
  await deriveQueued(bench)
  return bench
}

/**
 * Stores the claim a model reads from the live version of the message, that Maya Okafor owns the ticket, and folds it into the facts;
 * of a message `statedBench` cut beside its own, before the ticket's later version is read.
 */
export function stateOwner(bench: Bench, stating: SourceEvent): void {
  const object = { accountId: ACCOUNT, source: stating.source, objectId: stating.objectId }
  const eventSeq = readHead(bench.db, object)?.latestSeq ?? 0
  const start = storedVersion(bench.db, eventSeq)?.text?.indexOf(STATED_OWNER) ?? -1
  // Extraction keys a person as the item's own account does: the claim then corroborates the tracker's stretch of the same value.
  const tracked = objectClaims(bench.db, TRACKED_TICKET).find(({ predicate }) => predicate === "owner")
  if (tracked === undefined || start < 0) throw new Error(`no owner of the ticket, or no "${STATED_OWNER}" in ${stating.objectId}`)
  const id = `claim:${stating.objectId}`
  insertClaim(bench.db, {
    ...object,
    id,
    eventSeq,
    ordinal: start,
    subjectId: TRACKED_SUBJECT,
    predicate: "owner",
    op: "set",
    valueKind: tracked.valueKind,
    valueKey: tracked.valueKey,
    valueText: tracked.valueText,
    valueCategory: null,
    effectiveFrom: STATED_AT,
    effectiveBasis: "stated",
    assertedAt: STATED_AT,
    actorIdentityId: null,
    tier: TIERS.written,
    method: "llm",
    quote: { speechAct: "states", start, end: start + STATED_OWNER.length },
    derivationId: id
  })
  recomputeKey(bench.db, { subjectId: TRACKED_SUBJECT, predicate: "owner" }, new Date(NOW).toISOString())
}

/** What a test says of a decision a model read about a topic, as extraction stores one. */
export interface Decided {
  topicId: string
  event: SourceEvent
  /** Its words, which the live version of the event's object holds. */
  words: string
  at: string
  valueKey: string
  /** How strongly it is held: written when omitted. */
  tier?: number
  /** The question it was read with; none is kept when omitted. */
  question?: string
}

/** Stores a decision a model read from the live version of the event's object, quoted where its words stand, said where it is spoken. */
export function decideOn(bench: Bench, { topicId, event, words, at, valueKey, tier = TIERS.written, question }: Decided): void {
  const object = { accountId: ACCOUNT, source: event.source, objectId: event.objectId }
  const eventSeq = readHead(bench.db, object)?.latestSeq ?? 0
  const start = storedVersion(bench.db, eventSeq)?.text?.indexOf(words) ?? -1
  if (start < 0) throw new Error(`the live version of ${event.objectId} does not hold "${words}"`)
  const id = `claim:${event.objectId}:${start}`
  insertClaim(bench.db, {
    ...object,
    id,
    eventSeq,
    ordinal: start,
    subjectId: topicId,
    predicate: "decision",
    op: "set",
    valueKind: "text",
    valueKey,
    valueText: words,
    valueCategory: null,
    effectiveFrom: at,
    effectiveBasis: tier === TIERS.spoken ? "said" : "stated",
    assertedAt: at,
    actorIdentityId: null,
    tier,
    method: "llm",
    quote: { speechAct: "decides", start, end: start + words.length },
    derivationId: `reading:${event.objectId}`
  })
  if (question !== undefined) keepQuestions(bench.db, [{ claimId: id, question, names: true }])
}

/** The id of the stored chunk with this title. */
export function chunkTitled(db: Db, title: string): string {
  const chunk = db.get<{ id: string }>("SELECT id FROM chunk WHERE title = ?", title)
  if (chunk === undefined) throw new Error(`no chunk is titled ${title}`)
  return chunk.id
}

/** A made-up chunk that no store holds, for what only reads one. */
export function chunkRow(change: Partial<ChunkRow> = {}): ChunkRow {
  const text = "The rollout starts on Monday."
  return {
    id: "made-up-chunk",
    accountId: "acct-work",
    source: "slack",
    unitKey: "thread:m1",
    ordinal: 0,
    unitKind: "thread",
    title: "#launch: The rollout starts on Monday.",
    text,
    spans: [{ objectId: "m1", eventSeq: 4, start: 0, end: text.length }],
    textHash: "made-up-text-hash",
    metaHash: "made-up-meta-hash",
    url: "https://chat.example.test/launch/m1",
    ts: at(0),
    visibility: "public",
    derivationId: "made-up-derivation",
    titleObjectId: null,
    ...change
  }
}

/**
 * A made-up chunk of these parts, each on a line of its own and the span of an event of its own: the first part is of
 * the event numbered `firstSeq`, the next of the one after it.
 */
export function chunkOf(parts: readonly string[], change: Partial<ChunkRow> = {}, firstSeq = 1): ChunkRow {
  const spans = parts.map((part, index) => {
    const start = parts.slice(0, index).reduce((length, before) => length + before.length + 1, 0)
    return { objectId: `object-${firstSeq + index}`, eventSeq: firstSeq + index, start, end: start + part.length }
  })
  return chunkRow({ text: parts.join("\n"), spans, ...change })
}

/** A stretch of a made-up channel as a chunk that no store holds: two messages, the first on who leads the work and when it is due. */
export const CHANNEL_CHUNK = chunkOf(
  [
    "Jonas Reiter (2026-10-01 09:45): Kicking off the billing migration. Maya is leading it, tracked in ENG-101. The target is Nov 14, ahead of the November invoice run.",
    "Maya Okafor (2026-10-01 09:52): Dual-write goes on next week. Theo is helping with the ledger side."
  ],
  { id: "channel", unitKind: "window", title: "#billing-migration, 2026-10-01 09:45", ts: "2026-10-01T09:52:00.000Z" }
)

/** The issue the two messages speak of, as a chunk of its own: its source has since recorded another owner and a later day. */
export const ISSUE_CHUNK = chunkOf(
  [
    [
      "ENG-101 Billing migration",
      "Move invoice and payment writes to the ledger service.",
      "Status: In progress · Assignee: Theo Brandt · Due date: 2026-11-21",
      "History:",
      "2026-10-10: assignee Maya Okafor → Theo Brandt",
      "2026-10-20: due date 2026-11-14 → 2026-11-21"
    ].join("\n")
  ],
  { id: "issue", source: "linear", unitKind: "issue", title: "ENG-101 Billing migration", ts: "2026-10-20T11:30:00.000Z" },
  3
)

/** When the events happened that the two chunks were cut from: each of the two messages, and the issue's last change. */
export const CHUNK_EVENT_TIMES: EventTimes = new Map([
  [1, "2026-10-01T09:45:00.000Z"],
  [2, "2026-10-01T09:52:00.000Z"],
  [3, "2026-10-20T11:30:00.000Z"]
])

/** A whole believed row, by default Theo Brandt's ownership of ENG-101 from a change its tracker recorded on 2026-10-10. */
export function stretch(change: Partial<DatedFact> = {}): DatedFact {
  return {
    subjectId: "entity-eng-101",
    predicate: "owner",
    episodeId: "owner-theo",
    valueKind: "identity",
    valueKey: "identity-theo",
    valueText: "Theo Brandt",
    valueCategory: null,
    validFrom: "2026-10-10T09:30:00.000Z",
    validTo: null,
    closedBy: null,
    status: "asserted",
    tier: 1,
    single: true,
    recordedAt: "2026-12-06T09:00:00.000Z",
    retractedAt: null,
    retractReason: null,
    basis: "recorded",
    ...change
  }
}

export interface SearchOptions {
  /** How each leg is said to have ended; every one of them well when omitted. */
  legs?: Retrieval["legs"]
  /** The legs that found each chunk, in the chunks' order; the keyword leg alone for a chunk the list does not reach. */
  foundBy?: readonly RetrievalLeg[][]
  /** How long a search takes on the bench's clock. */
  searchMs?: number
  /** How long the search says its ranking took, without the wait for the question's vector. */
  rankMs?: number
  /** Called while a search is under way. */
  onSearch?: () => void
  /** The chunks a search for each of these queries answers with, best first; a search for any other answers with the chunks given. */
  byQuery?: Readonly<Record<string, readonly string[]>>
}

/**
 * A search that finds nothing by itself: it answers with the chunks the test names, best first, or with those it names for the
 * search's query, and keeps what it was asked.
 */
export function retrieverOf(
  bench: Bench,
  chunkIds: readonly string[],
  { legs = ALL_LEGS_OK, foundBy = [], searchMs = 0, rankMs = 0, onSearch, byQuery = {} }: SearchOptions = {}
): { retrieve: Rank; asked: RetrieveInput[] } {
  const asked: RetrieveInput[] = []
  const answers = new Map(Object.entries(byQuery))
  const retrieve: Rank = (input) => {
    asked.push(input)
    bench.clock.advance(searchMs)
    onSearch?.()
    const hits = (answers.get(input.query) ?? chunkIds).map((chunkId, index) => {
      const row = bench.db.get<{ rowid: number }>("SELECT rowid FROM chunk WHERE id = ?", chunkId)
      return { chunkId, chunkRowid: row?.rowid ?? -1, score: 1 / (index + 1), legs: foundBy[index] ?? ["keyword" as const] }
    })
    return Promise.resolve({ hits, legs, rankMs })
  }
  return { retrieve, asked }
}

/** A place in a scripted reply where it waits until the test lets it go on. */
export interface Pause {
  /** Resolves once the reply has got there: whoever reads it has read all that was scripted before, and waits for more. */
  reached: Promise<void>
  /** Lets the reply go on. */
  resume(): void
}

/** One step of a scripted reply: a piece of it, its end, a failure in its place, or a pause. */
export type ReplyStep =
  | { type: "event"; event: LlmEvent; afterMs: number }
  | { type: "throw"; error: unknown; afterMs: number }
  | { type: "pause"; arrive(): void; resumed: Promise<void> }

/** A piece of text in a scripted reply, arriving so many milliseconds after what came before it. */
export function said(text: string, afterMs = 0): ReplyStep {
  return { type: "event", event: { type: "text", text }, afterMs }
}

/** The end of a scripted reply. */
export function ended(stop: Extract<LlmEvent, { type: "end" }>["stop"] = "complete", afterMs = 0): ReplyStep {
  return { type: "event", event: { type: "end", usage: USAGE, stop }, afterMs }
}

/** The end of a scripted reply whose provider counted what it used as `usage`, or gave no count. */
export function endedUsing(usage: LlmUsage | null, stop: Extract<LlmEvent, { type: "end" }>["stop"] = "complete", afterMs = 0): ReplyStep {
  return { type: "event", event: { type: "end", usage, stop }, afterMs }
}

/** A call in a scripted turn, told so many milliseconds after what came before it. */
export function called(call: LlmToolCall, afterMs = 0): ReplyStep {
  return { type: "event", event: { type: "tool_call", call }, afterMs }
}

/** The end of a scripted turn that asks for the calls it told: `replay` is what goes back with their results. */
export function askedFor(replay: LlmReplay, afterMs = 0, usage: LlmUsage | null = USAGE): ReplyStep {
  return { type: "event", event: { type: "end", usage, stop: "tool_calls", replay }, afterMs }
}

/** A failure in place of the rest of a scripted reply. */
export function threw(error: unknown, afterMs = 0): ReplyStep {
  return { type: "throw", error, afterMs }
}

/**
 * What makes a round's vectors in the test's stead: it keeps every request it is sent, and answers each query as `vectorOf`
 * says, by default with no vector.
 */
export function embedderOf(vectorOf: (query: string) => QueryVector = () => "off"): {
  embedQueries: EmbedQueries
  requests: Parameters<EmbedQueries>[]
} {
  const requests: Parameters<EmbedQueries>[] = []
  const embedQueries: EmbedQueries = (queries, options) => {
    requests.push([[...queries], options])
    return Promise.resolve(queries.map((query) => vectorOf(query)))
  }
  return { embedQueries, requests }
}

export function pause(): Pause & { step: ReplyStep } {
  let arrive = (): void => {}
  let resume = (): void => {}
  const reached = new Promise<void>((resolve) => {
    arrive = resolve
  })
  const resumed = new Promise<void>((resolve) => {
    resume = resolve
  })
  return { reached, resume: () => resume(), step: { type: "pause", arrive: () => arrive(), resumed } }
}

/** A checker's reply as a test scripts one. */
export function verdict(verdict: ClaimVerdict, support: string[] = [], against: string[] = []): string {
  return JSON.stringify({ support, against, verdict })
}

const NOTHING_STATED = verdict("NOT_STATED")

interface RunnerCall {
  role: string
  request: RoleRequest
  purposeRef: string | undefined
}

/**
 * A model runner whose replies the test scripts piece by piece; it keeps every request it was sent. Like a real runner
 * it ends a reply with a cancellation when the request's signal aborts, unless it is built to go on regardless.
 */
export class ScriptedRunner implements ModelRunner {
  readonly calls: RunnerCall[] = []
  private readonly replies: ReplyStep[][] = []
  private readonly checks: ReplyStep[][] = []

  constructor(
    private readonly clock: FakeClock,
    private readonly options: { ignoresAbort?: boolean; onCall?: (role: string) => void } = {}
  ) {}

  /** Scripts the reply to the next call that has none yet. */
  reply(...steps: ReplyStep[]): void {
    this.replies.push(steps)
  }

  /** Scripts the reply to the next line check that has none yet. One that is left without is answered NOT_STATED. */
  check(...steps: ReplyStep[]): void {
    this.checks.push(steps)
  }

  /** The calls made for a role, in order. */
  callsTo(role: string): RunnerCall[] {
    return this.calls.filter((call) => call.role === role)
  }

  stream(role: string, request: RoleRequest, purposeRef?: string): AsyncIterable<LlmEvent> {
    this.calls.push({ role, request, purposeRef })
    this.options.onCall?.(role)
    if (role === "classify") return this.play(this.checks.shift() ?? [said(NOTHING_STATED), ended()], request.signal)
    const steps = this.replies.shift()
    if (steps === undefined) throw new Error("the test scripted no reply for this call")
    return this.play(steps, request.signal)
  }

  embed(): Promise<Float32Array[]> {
    return Promise.reject(new Error("the fast path embeds nothing itself"))
  }

  embedding(): null {
    return null
  }

  private async *play(steps: ReplyStep[], signal: AbortSignal | undefined): AsyncGenerator<LlmEvent> {
    for (const step of steps) {
      if (step.type === "pause") {
        step.arrive()
        await (this.options.ignoresAbort === true ? step.resumed : unlessAborted(step.resumed, signal))
        continue
      }
      this.clock.advance(step.afterMs)
      if (step.type === "throw") throw step.error
      yield step.event
    }
  }
}

function unlessAborted(wait: Promise<void>, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new ProviderError("openai", "cancelled")), { once: true })
    void wait.then(resolve)
  })
}

type EndEvent = Extract<AnswerEvent, { type: "end" }>

/** A sink that keeps everything it is told, in order, and lets a test wait for the end of an answer. */
export class Told {
  readonly events: AnswerEvent[] = []
  private readonly waiting = new Map<string, (end: EndEvent) => void>()

  readonly sink: AnswerSink = (event) => {
    this.events.push(event)
    if (event.type === "end") this.waiting.get(event.answerId)?.(event)
  }

  /** The end of an answer, once the engine has told it. */
  end(answerId: string): Promise<EndEvent> {
    const told = this.events.find((event): event is EndEvent => event.type === "end" && event.answerId === answerId)
    return told === undefined ? new Promise((resolve) => this.waiting.set(answerId, resolve)) : Promise.resolve(told)
  }

  /** What was told of one answer, each event without the answer's id. */
  of(answerId: string): unknown[] {
    return this.events.filter((event) => event.answerId === answerId).map(({ answerId: _id, ...rest }) => rest)
  }

  /** The kinds of event told of one answer, in order. */
  kinds(answerId: string): string[] {
    return this.events.filter((event) => event.answerId === answerId).map((event) => event.type)
  }
}

export interface Setup {
  bench: Bench
  engine: AnswerEngine
  runner: ScriptedRunner
  logger: MemoryLogger
  told: Told
  /** What the search was asked. */
  asked: RetrieveInput[]
}

export interface EngineOptions extends SearchOptions {
  runner?: ScriptedRunner
  /** A search to use in place of the one that answers with the chunks. */
  retrieve?: Rank
  /** A sink to use in place of the one that keeps what it is told. */
  sink?: AnswerSink
  /** Where a meeting in session was said to; without it no meeting is in session. */
  saidTo?: (meetingId: string) => number | undefined
  /** The brief of a meeting in session; without it no meeting has one. */
  briefFor?: (meetingId: string) => MeetingBrief | undefined
  /** What brings a subject's facts up to date, in place of the reading of the bench's own log. */
  bringUpToDate?: BringUpToDate
  /** What a deeper search takes; without it, no answer follows up. */
  followUp?: FollowUpSeams
}

/** An engine over a bench, a scripted runner and a search that answers with the chunks titled so, best first. */
export function engineOver(bench: Bench, titles: readonly string[], options: EngineOptions = {}): Setup {
  const runner = options.runner ?? new ScriptedRunner(bench.clock)
  const logger = new MemoryLogger()
  const told = new Told()
  const chunkIds = titles.map((title) => chunkTitled(bench.db, title))
  const { retrieve, asked } = retrieverOf(bench, chunkIds, options)
  const engine = createAnswerEngine({
    ...bench,
    logger,
    runner,
    retrieve: options.retrieve ?? retrieve,
    bringUpToDate: options.bringUpToDate ?? upToDateOn(bench),
    sink: options.sink ?? told.sink,
    saidTo: options.saidTo ?? (() => undefined),
    briefFor: options.briefFor ?? (() => undefined),
    followUp: options.followUp
  })
  return { bench, engine, runner, logger, told, asked }
}
