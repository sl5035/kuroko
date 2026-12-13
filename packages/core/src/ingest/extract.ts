import { RpcError, SETTINGS, type ExtractionDropReason } from "@kuroko/protocol"
import { z } from "zod"
import { resolveDatePhrase } from "../ledger/dates"
import { extractionDerivationIdOf } from "../ledger/ids"
import { TIERS } from "../ledger/predicates"
import { servingModel, type ModelCatalog, type TextRole } from "../models/config"
import { ProviderError, type ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { errorFields, type Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import type { Secrets } from "../platform/secrets"
import { isBeingRemoved, readAccountState } from "../store/accounts"
import { resolveName } from "../store/aliases"
import type { UnitRef } from "../store/chunks"
import { keyClaims, type FactKey, type NewClaim } from "../store/claims"
import type { Db } from "../store/database"
import { erasedSince, type ObjectRef } from "../store/events"
import { deleteExtractionRuns, hasExtractionRun, insertExtractionRun, unitRuns, unitsOwedExtraction } from "../store/extractionRuns"
import { MEETINGS_ACCOUNT } from "../store/meetings"
import type { BudgetClass } from "../store/modelCalls"
import { identitiesInUse, readIdentity, readPrincipal } from "../store/people"
import { readProductSetting } from "../store/settings"
import {
  firstStatedTimes,
  planDecisions,
  replaceDecidedReading,
  settles,
  writtenDecisionPlaces,
  type DecisionPlan,
  type DecisionSearch,
  type Judged,
  type VerdictAsk
} from "./decisions"
import { unitMembers } from "./derive"
import { isoTime } from "./encoding"
import {
  checkStatements,
  claimsOf,
  type CheckedReply,
  type PassedStatement,
  type RecordedState,
  type StatementLookups
} from "./extractChecks"
import { EXTRACTED_UNIT_KINDS, extractContext, type ExtractContext, type Unread } from "./extractContext"
import { extractPromptOf, extractRequest, readExtractReply, type ExtractReply } from "./extractPrompt"
import { bringFactsUpToDate } from "./facts"
import { enqueue, type JobHandlers, type JobRequest } from "./jobs"
import { buildUnit, type UnitKind } from "./units"
import { decisionsOnRecord, topicsFound, type TopicSearch } from "./topicSearch"
import { judgeDecisions } from "./verdict"

/** The kind of the jobs that read a unit's text for claims. */
export const EXTRACT_JOB = "extract"
/** The kind of the jobs that take what a unit's readings gave once its cut finds it gone from sight: they put nothing to a model. */
export const EXTRACT_GONE_JOB = "extract-gone"
/** Names the code that makes claims of statements; with the prompt's version and the model, it names a reading of a unit. */
export const EXTRACTOR_VERSION = "extract-rules-2"
/** How long a stretch of a kept meeting waits after its last line before it is read, and the longest it waits after its first. */
export const MEETING_QUIET_MS = 60_000
export const MEETING_LONGEST_WAIT_MS = 600_000
/** How a stretch of a kept meeting waits to be read, whether a line of it or a pass queued it. */
export const MEETING_READING_WAIT: Readonly<{ delayMs: number; maxWaitMs: number }> = {
  delayMs: MEETING_QUIET_MS,
  maxWaitMs: MEETING_LONGEST_WAIT_MS
}
/** How many units a start's pass reads from the store before the event loop gets its turn. */
export const OWED_PAGE = 1_000

export interface ExtractSeams {
  db: Db
  clock: Clock
  logger: Logger
  models: Pick<ModelRunner, "stream">
  /** The model that serves the `extract` role now, or null while none does: then no unit is put to a model, and nothing new is noted. */
  extractionModel(): string | null
  /** The model that serves the verdict's role now, or null while none does: then a pair only a verdict could tell apart goes apart. */
  verdictModel(): string | null
  /**
   * The core's search, by which a reading is shown the decisions on record its words may bear on, and a decision whose question names
   * no topic looks for one; with none, a reading is shown none, and such a decision founds its own topic.
   */
  topicSearch?: TopicSearch
  /** Told the ids of the subjects whose facts a reading, or an item brought up to date, changed, once stored; never of none. */
  onFactsChanged?(subjectIds: string[]): void
}

/** How one reading is asked for: for whom the call is, and whether a unit already read in its state is read again. */
export interface ExtractOptions {
  budget: BudgetClass
  signal?: AbortSignal
  again?: boolean
}

/** What came of putting one unit to the extraction model. */
export type ExtractOutcome =
  | {
      outcome: "read"
      derivationId: string
      proposed: number
      passed: PassedStatement[]
      stored: number
      dropped: Record<ExtractionDropReason, number>
    }
  | { outcome: "unanswered"; derivationId: string; why: "unreadable" | "refused" | "bad_request" }
  | {
      outcome: "skipped"
      why: Unread | "no_model" | "being_removed" | "already_read" | "superseded"
    }

type Skipped = Extract<ExtractOutcome, { outcome: "skipped" }>

/** A reading under way: what the model is sent, under which model, instructions and name, and from when a deletion of what it is sent counts. */
interface Started {
  context: ExtractContext
  model: string
  promptVersion: string
  derivationId: string
  startedAt: string
}

/** What the provider gave: the reply's text, or its refusal of this request, which sending it again would meet too. */
type Answer = { text: string } | { refused: "refused" | "bad_request" }

/**
 * What a reply gave before it is stored: the reply as read, when the objects of its written decisions first stated them, once its
 * decisions whose questions name no topic were looked up, the topics found, and once its pairs were put to the verdict, what came of them.
 */
interface Read {
  reply: ExtractReply | undefined
  stated: ReadonlyMap<string, string>
  found?: ReadonlyMap<string, readonly string[]>
  verdicts?: Verdicts
}

/** The pairs a reading listed for the verdict, what came of each one answered, by the place of its decision, and how many were asked. */
interface Verdicts {
  asks: readonly VerdictAsk[]
  judged: ReadonlyMap<string, readonly Judged[]>
  asked: number
}

/** A reading whose decisions wait for a search, or for a verdict on these pairs: nothing of it is stored yet. */
interface Asking {
  asks: readonly VerdictAsk[]
  searches: readonly DecisionSearch[]
}

/** What a reading would store as the store stands: its statements checked, the claims made of them, and where its decisions go. */
interface Planned {
  checked: CheckedReply
  claims: NewClaim[]
  decisions: DecisionPlan
  previous: string[]
  at: string
}

/**
 * What a reading stored: the reply as read, the statements code kept and dropped, its claims, where its decisions went, and the
 * keys whose facts changed.
 */
interface Stored {
  reply: ExtractReply | undefined
  checked: CheckedReply
  claims: number
  decisions: DecisionPlan
  changed: FactKey[]
  /** How many pairs were put to the verdict. */
  asked: number
}

const UNIT_SCHEMA = z.strictObject({ accountId: z.string(), source: z.string(), unitKey: z.string() })

// What people write is read once it is cut. A kept meeting's stretch is queued by the meeting log, a quiet minute after its last
// line, and an item's own record is read by code.
const WRITTEN_UNIT_KINDS: readonly UnitKind[] = ["thread", "window", "comment", "document"]

/** Queues the reading of a unit: due at once, or after a quiet period, as `enqueue` puts a request off. */
export function enqueueExtraction(
  seams: { db: Db; clock: Clock; random: Random },
  unit: UnitRef,
  wait?: { delayMs: number; maxWaitMs: number }
): void {
  enqueue(seams, { ...unitJob(EXTRACT_JOB, unit), ...wait })
}

/**
 * After a cut that changed a unit's chunks or found it gone: queues its reading when it is written text of an account the core runs and a
 * model serves the role, or when it is gone and holds a stored reading, whose claims then go without a model.
 */
export function extractionAfterCut(
  seams: { db: Db; clock: Clock; random: Random; extractionModel(): string | null },
  unit: UnitRef,
  kind: UnitKind | undefined
): void {
  const { db, extractionModel } = seams
  if (kind === undefined) {
    // Under a kind of its own, which the cap never holds: what a source hid stops being believed whatever was spent.
    if (unitRuns(db, unit).length > 0) enqueue(seams, unitJob(EXTRACT_GONE_JOB, unit))
    return
  }
  if (!WRITTEN_UNIT_KINDS.includes(kind) || readAccountState(db, unit.accountId)?.managed !== true) return
  if (extractionModel() !== null) enqueueExtraction(seams, unit)
}

/** What a job runner needs to read the units that were queued, each as unprompted work, and to take what gone units' readings gave. */
export function extractionHandlers(seams: ExtractSeams): JobHandlers {
  // With no model, a reading runs only what needs none: a unit still gone loses what it gave, and one back in sight waits for its own.
  const withNoModel: ExtractSeams = { ...seams, extractionModel: () => null }
  return {
    [EXTRACT_JOB]: async (payload, signal) => {
      await extractUnit(seams, UNIT_SCHEMA.parse(payload), { budget: "unprompted", signal })
    },
    [EXTRACT_GONE_JOB]: async (payload, signal) => {
      await extractUnit(withNoModel, UNIT_SCHEMA.parse(payload), { budget: "unprompted", signal })
    }
  }
}

/** Queues every unit a start owes extraction, a page at a time with a turn of the event loop after each, and returns how many. */
export async function enqueueExtractionOwed(seams: { db: Db; clock: Clock; random: Random }): Promise<number> {
  const { db, clock } = seams
  let queued = 0
  let after: UnitRef | null = null
  for (;;) {
    const page = db.transaction(() => {
      const owed = unitsOwedExtraction(db, { kinds: EXTRACTED_UNIT_KINDS, after, limit: OWED_PAGE })
      // Queued at once, a stretch still being spoken would be read half-said, and again once its quiet minute is over.
      for (const unit of owed) enqueueExtraction(seams, unit, unit.accountId === MEETINGS_ACCOUNT ? MEETING_READING_WAIT : undefined)
      return owed
    })
    const last = page.at(-1)
    if (last === undefined) return queued
    queued += page.length
    after = last
    // One page, then the event loop gets its turn: live work never waits for more than a page of this.
    await clock.turn()
  }
}

/**
 * The model that serves the `extract` role now, or null while none does. Its setting alone is read, and one that no longer fits goes
 * unlogged: every cut asks this, and each call of the model logs it already.
 */
export function servingExtractionModel(db: Db, secrets: Secrets, catalog: ModelCatalog): string | null {
  return servingRoleModel(db, secrets, catalog, "extract")
}

/** The model that serves `role` now, or null while none does, read as the extraction model is: its setting alone, unlogged. */
export function servingRoleModel(db: Db, secrets: Secrets, catalog: ModelCatalog, role: TextRole): string | null {
  const roles = readProductSetting(db, "models.roles", SETTINGS["models.roles"]).value
  return servingModel(role, { "models.roles": roles }, secrets, catalog)?.model ?? null
}

/**
 * Puts one unit to the model and stores what code keeps of its reply, replacing what the unit's earlier readings gave. `again` reads a
 * unit already read in its state. Throws what the provider failed with when sending it again could succeed.
 */
export async function extractUnit(seams: ExtractSeams, unit: UnitRef, options: ExtractOptions): Promise<ExtractOutcome> {
  const { db, clock, logger } = seams
  const began = clock.monotonic()
  const opened = startReading(seams, unit, options)
  if ("outcome" in opened) return opened
  const started = await withDecisionsOnRecord(seams, opened, options)
  const answer = await ask(seams, started, options)
  // No key serves the role any more: nothing is noted, so the unit is read once one does again.
  if (answer === undefined) return skipped("no_model")
  const reply = "text" in answer ? readExtractReply(answer.text) : undefined
  const places = reply === undefined ? [] : writtenDecisionPlaces(reply, started.context)
  // Outside the store's transaction, with a turn after each version: dating a decision may fold a hundred versions of its object.
  const stated = await firstStatedTimes({ db, clock }, places, options.signal)
  const read: Read = { reply, stated }
  const planned = db.transaction(() => storeOrAsk(seams, started, read, options))
  const stored = "asks" in planned ? await storeAsked(seams, started, read, planned, options) : planned
  if ("outcome" in stored) return stored
  tellOnce(seams, subjectsOf(stored.changed))
  const { context, derivationId } = started
  const accountId = unit.accountId
  if ("refused" in answer || stored.reply === undefined) {
    const why = "refused" in answer ? answer.refused : "unreadable"
    logger.warn("ingest", "extract_unanswered", { accountId, unit: context.kind, why })
    return { outcome: "unanswered", derivationId, why }
  }
  const { passed, dropped } = stored.checked
  const { decisions } = stored
  const proposed = stored.reply.claims.length
  // Counts and kinds only: a unit's key can be a file's path, and what its lines and the reply say stays out of the log.
  logger.info("ingest", "extracted", {
    accountId,
    unit: context.kind,
    lines: context.lines.length,
    proposed,
    passed: passed.length,
    stored: stored.claims,
    dropped: Object.values(dropped).reduce((sum, count) => sum + count, 0),
    decisions: decisions.claims.length,
    topics: decisions.topics.length,
    verdicts: stored.asked,
    left: decisions.left,
    durationMs: Math.round(clock.monotonic() - began)
  })
  return { outcome: "read", derivationId, proposed, passed, stored: stored.claims, dropped }
}

/**
 * The first look at a unit, in one transaction: what an unread unit's readings gave goes, and a unit too long to send is noted as read
 * with nothing kept. The subjects that look changed, an item brought up to date among them, are told once it is stored.
 */
function startReading(seams: ExtractSeams, unit: UnitRef, { again = false }: ExtractOptions): Skipped | Started {
  const { db, clock, logger, extractionModel } = seams
  const changed: string[] = []
  const facts = { db, clock, logger, onFactsChanged: (subjectIds: string[]) => void changed.push(...subjectIds) }
  const bringUpToDate = (subjectId: string): void => bringFactsUpToDate(facts, subjectId)
  const started = db.transaction((): Skipped | Started => {
    // What an account on its way out holds goes with it: a reading now would write what its removal is taking away.
    if (isBeingRemoved(db, unit.accountId)) return skipped("being_removed")
    const at = isoTime(clock.now())
    const context = extractContext({ db, timeZone: clock.timeZone(), bringUpToDate }, unit)
    if ("unread" in context && context.unread !== "too_long") {
      changed.push(...subjectsOf(replaceReadings(db, unitRuns(db, unit), [], null, at)))
      return skipped(context.unread)
    }
    const model = extractionModel()
    if (model === null) return skipped("no_model")
    // The instructions that list the decisions on record are given where the core can search for them.
    const promptVersion = extractPromptOf(seams.topicSearch !== undefined).version
    const derivationId = derivationOf(model, context.memberEventIds, promptVersion)
    if ("unread" in context) {
      changed.push(...subjectsOf(replaceReadings(db, unitRuns(db, unit), [], null, at)))
      insertExtractionRun(db, { derivationId, ...unit, model, promptVersion, proposed: 0, kept: 0, at }, [])
      // Its kind and never its key, which can be a file's path.
      logger.info("ingest", "extract_left", { accountId: unit.accountId, unit: kindOf(db, unit), why: "too_long", chars: context.chars })
      return skipped("too_long")
    }
    if (!again && hasExtractionRun(db, derivationId)) return skipped("already_read")
    return { context, model, promptVersion, derivationId, startedAt: at }
  })
  tellOnce(seams, changed)
  return started
}

/**
 * The reading with the decisions on record its words may bear on, found by the core's search, among what it sends; as it is without
 * that search. The search is metered as the reading's own call is: for whom, and under its id.
 */
async function withDecisionsOnRecord(seams: ExtractSeams, started: Started, { budget, signal }: ExtractOptions): Promise<Started> {
  const { db, clock, topicSearch } = seams
  if (topicSearch === undefined) return started
  const { context, derivationId } = started
  const search = { db, search: topicSearch, timeZone: clock.timeZone() }
  const decisions = await decisionsOnRecord(search, context, { budget, signal, purposeRef: derivationId })
  const sent = [...context.sent]
  for (const { object } of decisions) if (!sent.some((one) => isSameObject(one, object))) sent.push(object)
  return { ...started, context: { ...context, decisions, sent } }
}

function isSameObject(a: ObjectRef, b: ObjectRef): boolean {
  return a.accountId === b.accountId && a.source === b.source && a.objectId === b.objectId
}

/** Gathers the text of the model's reply; undefined where no key serves the role any more. */
async function ask(
  { models }: ExtractSeams,
  { context, derivationId }: Started,
  { budget, signal }: ExtractOptions
): Promise<Answer | undefined> {
  let text = ""
  try {
    for await (const event of models.stream("extract", extractRequest(context, budget, signal), derivationId)) {
      if (event.type === "text") text += event.text
    }
  } catch (err) {
    if (err instanceof ProviderError && (err.failure === "refused" || err.failure === "bad_request")) return { refused: err.failure }
    if (err instanceof RpcError && err.code === "not_configured") return undefined
    throw err
  }
  return { text }
}

/**
 * Stores what code keeps of a reply in place of what the unit's earlier readings gave, unless what the model was sent changed while it
 * read: then nothing a word of it shaped is stored. Where a decision needs a search, or a pair a verdict, first, nothing is written yet.
 */
function storeOrAsk(seams: ExtractSeams, started: Started, read: Read, options: ExtractOptions): Skipped | Stored | Asking {
  const planned = planReading(seams, started, read, options)
  if ("outcome" in planned) return planned
  const { asks, searches } = planned.decisions
  return asks.length > 0 || searches.length > 0 ? { asks, searches } : storeReading(seams, started, read, planned)
}

/**
 * Looks up the decisions whose questions name no topic, outside any transaction, and plans the reading again with the topics found;
 * then puts each pair it lists to the verdict and stores the reading by what came of them.
 */
async function storeAsked(
  seams: ExtractSeams,
  started: Started,
  read: Read,
  asking: Asking,
  options: ExtractOptions
): Promise<Skipped | Stored> {
  if (asking.searches.length === 0) return storeJudged(seams, started, read, asking.asks, options)
  const { db, topicSearch } = seams
  // Metered as the reading's own call was: for whom, and under its id.
  const metered = { budget: options.budget, signal: options.signal, purposeRef: started.derivationId }
  const { unit } = started.context
  const found = topicSearch === undefined ? new Map() : await topicsFound({ db, search: topicSearch }, unit, asking.searches, metered)
  const searched: Read = { ...read, found }
  const planned = db.transaction(() => storeOrAsk(seams, started, searched, options))
  return "asks" in planned ? storeAsked(seams, started, searched, planned, options) : planned
}

/**
 * Puts each pair to the verdict outside any transaction, then stores the reading by what came of them in one transaction, unless what
 * the model or a verdict read changed meanwhile.
 */
async function storeJudged(
  seams: ExtractSeams,
  started: Started,
  read: Read,
  asks: readonly VerdictAsk[],
  options: ExtractOptions
): Promise<Skipped | Stored> {
  const judged: Read = { ...read, verdicts: await judge(seams, started, asks, options) }
  return seams.db.transaction(() => {
    const planned = planReading(seams, started, judged, options)
    return "outcome" in planned ? planned : storeReading(seams, started, judged, planned)
  })
}

/**
 * Puts each pair to the verdict in turn, as the reading's own call was made: for whom, and under its id. A failure leaves its pair
 * unjudged, so the reading is stored and its own call is not made again; a stopped job ends as that call would. A decision is put to no
 * further pair once one settles where it goes, or fails.
 */
async function judge(
  { db, models, logger }: ExtractSeams,
  started: Started,
  asks: readonly VerdictAsk[],
  { budget, signal }: ExtractOptions
): Promise<Verdicts> {
  const { context, derivationId } = started
  const judged = new Map<string, Judged[]>()
  const settled = new Set<string>()
  let asked = 0
  const judgedFrom = asks.map(({ standing }) => standing)
  for (const { placeId, standingClaimId, pair } of asks) {
    if (settled.has(placeId)) continue
    // A reading that would not be stored sends no more words, those of what a source deleted meanwhile least of all.
    if (changedMeanwhile(db, started, judgedFrom)) break
    asked += 1
    try {
      const verdict = await judgeDecisions(models, pair, { budget, purposeRef: derivationId, signal })
      judged.set(placeId, [...(judged.get(placeId) ?? []), { standingClaimId, judged: verdict }])
      if (settles(verdict)) settled.add(placeId)
    } catch (err) {
      if (signal?.aborted === true) throw err
      logger.warn("ingest", "verdict_failed", { accountId: context.unit.accountId, unit: context.kind, ...errorFields(err) })
      settled.add(placeId)
    }
  }
  return { asks, judged, asked }
}

/**
 * Checks a reading against the store as it stands and plans what it would store, writing nothing; skipped where what the model or a
 * verdict read changed meanwhile. Pairs are listed for the verdict only until it has been asked.
 */
function planReading(
  seams: ExtractSeams,
  started: Started,
  { reply, stated, found, verdicts }: Read,
  { again = false }: ExtractOptions
): Skipped | Planned {
  const { db, clock, extractionModel, verdictModel, topicSearch } = seams
  const { context, model, derivationId } = started
  const { unit } = context
  if (isBeingRemoved(db, unit.accountId)) return skipped("being_removed")
  const judgedFrom = verdicts?.asks.map(({ standing }) => standing) ?? []
  if (changedMeanwhile(db, started, judgedFrom) || extractionModel() !== model) return skipped("superseded")
  if (!again && hasExtractionRun(db, derivationId)) return skipped("already_read")
  const timeZone = clock.timeZone()
  const checked = checkStatements(reply ?? { claims: [] }, context, lookupsOf(db, timeZone))
  const claims = claimsOf(checked.passed, context, derivationId)
  const at = isoTime(clock.now())
  const previous = unitRuns(db, unit)
  // Once the verdicts are in, a pair still unjudged goes to a topic of its own.
  const asking = verdicts === undefined && verdictModel() !== null
  // Searched once, and only while a verdict could take what the search finds.
  const searches = found === undefined && asking && topicSearch !== undefined
  const reading = { derivationId, previous, at, timeZone, verdicts: asking, searches, found: found ?? new Map(), stated }
  const decisions = planDecisions(db, checked.passed, context, reading, verdicts?.judged ?? new Map())
  return { checked, claims, decisions, previous, at }
}

/**
 * Stores what a reading planned in place of what the unit's earlier readings gave, noting it with every object whose words shaped it: those
 * the model was sent, of each decision in force a verdict filed one of its decisions against, and behind each earlier filing it keeps.
 */
function storeReading(seams: ExtractSeams, started: Started, { reply, verdicts }: Read, planned: Planned): Stored {
  const { db } = seams
  const { context, model, promptVersion, derivationId } = started
  const { checked, claims, decisions, previous, at } = planned
  const changed = replaceReadings(db, previous, claims, decisions, at)
  const proposed = reply?.claims.length ?? 0
  const kept = claims.length + decisions.claims.length
  const run = { derivationId, ...context.unit, model, promptVersion, proposed, kept, at }
  insertExtractionRun(db, run, [...context.sent, ...decisions.sent, ...decisions.inherited])
  return { reply, checked, claims: kept, decisions, changed, asked: verdicts?.asked ?? 0 }
}

/**
 * Whether what the model was sent, or a verdict read, changed while it read: an object of it deleted, at its head or behind a newer
 * version, or of an account on its way out, or the unit in another state.
 */
function changedMeanwhile(
  db: Db,
  { context, model, promptVersion, derivationId, startedAt }: Started,
  judgedFrom: readonly ObjectRef[]
): boolean {
  const read = [...context.sent, ...judgedFrom]
  if (erasedSince(db, read, startedAt)) return true
  const members = unitMembers(db, context.unit).map((member) => member.eventId)
  return derivationOf(model, members, promptVersion) !== derivationId
}

/**
 * Replaces every claim of a unit's stored readings, `previous`, by `claims` and the decisions a plan files, and deletes their notes;
 * returns the keys whose facts changed.
 */
function replaceReadings(
  db: Db,
  previous: readonly string[],
  claims: readonly NewClaim[],
  decisions: DecisionPlan | null,
  at: string
): FactKey[] {
  const changed = replaceDecidedReading(db, previous, claims, decisions, at)
  deleteExtractionRuns(db, previous)
  return changed
}

/** What the checks read of the store, in the transaction that stores what passes them. */
function lookupsOf(db: Db, timeZone: string): StatementLookups {
  return {
    personNamed: (name) => {
      // A name stands for a person only where it names one and nothing else.
      const [match, other] = resolveName(db, name)
      return match?.kind === "person" && other === undefined ? match.principalId : undefined
    },
    personName: (principalId) => readPrincipal(db, principalId)?.displayName ?? null,
    principalOf: (identityId) => readIdentity(db, identityId)?.principalId,
    identityIn: (principalId, { object }) => {
      const [identity, other] = identitiesInUse(db, principalId).filter(
        ({ accountId, source }) => accountId === object.accountId && source === object.source
      )
      return other === undefined ? identity?.id : undefined
    },
    statesOf: ({ entityId }) => {
      const states = new Map<string, RecordedState>()
      for (const claim of keyClaims(db, { subjectId: entityId, predicate: "status" })) {
        // Only the item's own record gives it a state: a status someone wrote of it is no state of it.
        if (claim.tier !== TIERS.tracker || claim.valueKind !== "category") continue
        const state = { key: claim.valueKey, name: claim.valueText, category: claim.valueCategory }
        states.set(JSON.stringify(state), state)
      }
      return [...states.values()]
    },
    readDate: (phrase, at) => resolveDatePhrase(phrase, { at: Date.parse(at), timeZone, direction: "future" })
  }
}

/** What names a reading of a unit in the state its members' versions are in, by this model under these rules and instructions. */
function derivationOf(model: string, eventIds: readonly string[], promptVersion: string): string {
  return extractionDerivationIdOf(EXTRACTOR_VERSION, promptVersion, model, eventIds)
}

/** The kind of a unit that is there, for the log. */
function kindOf(db: Db, unit: UnitRef): string | null {
  return buildUnit({ key: unit.unitKey, source: unit.source, members: unitMembers(db, unit) })?.kind ?? null
}

/** A job about one unit, named by its account, source and key. */
function unitJob(kind: string, { accountId, source, unitKey }: UnitRef): JobRequest {
  return { kind, key: JSON.stringify([accountId, source, unitKey]), payload: { accountId, source, unitKey } }
}

function subjectsOf(keys: readonly FactKey[]): string[] {
  return keys.map((key) => key.subjectId)
}

function skipped(why: Skipped["why"]): Skipped {
  return { outcome: "skipped", why }
}

/** Tells whoever listens of the subjects named, each once, and nobody when there are none. */
function tellOnce({ onFactsChanged }: Pick<ExtractSeams, "onFactsChanged">, subjectIds: readonly string[]): void {
  const once = [...new Set(subjectIds)]
  if (once.length > 0) onFactsChanged?.(once)
}
