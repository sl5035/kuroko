import { RpcError, type ExtractionDropReason } from "@kuroko/protocol"
import { z } from "zod"
import { resolveDatePhrase } from "../ledger/dates"
import { replaceReadingClaims } from "../ledger/facts"
import { extractionDerivationIdOf } from "../ledger/ids"
import { TIERS } from "../ledger/predicates"
import { ProviderError, type ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { isBeingRemoved } from "../store/accounts"
import { resolveName } from "../store/aliases"
import type { UnitRef } from "../store/chunks"
import { keyClaims, type FactKey, type NewClaim } from "../store/claims"
import type { Db } from "../store/database"
import { deletionReceivedSince, isErased } from "../store/events"
import { deleteExtractionRuns, hasExtractionRun, insertExtractionRun, unitRuns } from "../store/extractionRuns"
import type { BudgetClass } from "../store/modelCalls"
import { identitiesInUse, readIdentity, readPrincipal } from "../store/people"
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
import { extractContext, type ExtractContext, type Unread } from "./extractContext"
import { EXTRACT_PROMPT, extractRequest, readExtractReply, type ExtractReply } from "./extractPrompt"
import { bringFactsUpToDate } from "./facts"
import { enqueue, type JobHandlers } from "./jobs"
import { buildUnit } from "./units"

/** The kind of the jobs that read a unit's text for claims. */
export const EXTRACT_JOB = "extract"
/** Names the code that makes claims of statements; with the prompt's version and the model, it names a reading of a unit. */
export const EXTRACTOR_VERSION = "extract-rules-1"
/** How long a stretch of a kept meeting waits after its last line before it is read, and the longest it waits after its first. */
export const MEETING_QUIET_MS = 60_000
export const MEETING_LONGEST_WAIT_MS = 600_000
/** How many units a start's pass reads from the store before the event loop gets its turn. */
export const OWED_PAGE = 1_000

export interface ExtractSeams {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  models: Pick<ModelRunner, "stream">
  /** The model that serves the `extract` role now, or null while none does: then no unit is put to a model, and nothing new is noted. */
  extractionModel(): string | null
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

/** A reading under way: what the model is sent, under which model and name, and from when a deletion of what it is sent counts. */
interface Started {
  context: ExtractContext
  model: string
  derivationId: string
  startedAt: string
}

/** What the provider gave: the reply's text, or its refusal of this request, which sending it again would meet too. */
type Answer = { text: string } | { refused: "refused" | "bad_request" }

/** What a reading stored: the reply as read, the statements code kept and dropped, its claims, and the keys whose facts changed. */
interface Stored {
  reply: ExtractReply | undefined
  checked: CheckedReply
  claims: number
  changed: FactKey[]
}

const UNIT_SCHEMA = z.strictObject({ accountId: z.string(), source: z.string(), unitKey: z.string() })

/** Queues the reading of a unit: due at once, or after a quiet period, as `enqueue` puts a request off. */
export function enqueueExtraction(
  seams: { db: Db; clock: Clock; random: Random },
  { accountId, source, unitKey }: UnitRef,
  wait?: { delayMs: number; maxWaitMs: number }
): void {
  enqueue(seams, { kind: EXTRACT_JOB, key: JSON.stringify([accountId, source, unitKey]), payload: { accountId, source, unitKey }, ...wait })
}

/** What a job runner needs to read the units that were queued: each as unprompted work. */
export function extractionHandlers(seams: ExtractSeams): JobHandlers {
  return {
    [EXTRACT_JOB]: async (payload, signal) => {
      await extractUnit(seams, UNIT_SCHEMA.parse(payload), { budget: "unprompted", signal })
    }
  }
}

/**
 * Puts one unit to the model and stores what code keeps of its reply, replacing what the unit's earlier readings gave. `again` reads a
 * unit already read in its state. Throws what the provider failed with when sending it again could succeed.
 */
export async function extractUnit(seams: ExtractSeams, unit: UnitRef, options: ExtractOptions): Promise<ExtractOutcome> {
  const { db, clock, logger } = seams
  const began = clock.monotonic()
  const started = startReading(seams, unit, options)
  if ("outcome" in started) return started
  const answer = await ask(seams, started, options)
  // No key serves the role any more: nothing is noted, so the unit is read once one does again.
  if (answer === undefined) return skipped("no_model")
  const stored = db.transaction(() => storeReading(seams, started, answer, options))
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
      changed.push(...subjectsOf(replaceReadings(db, unit, [], at)))
      return skipped(context.unread)
    }
    const model = extractionModel()
    if (model === null) return skipped("no_model")
    const derivationId = derivationOf(model, context.memberEventIds)
    if ("unread" in context) {
      changed.push(...subjectsOf(replaceReadings(db, unit, [], at)))
      insertExtractionRun(db, { derivationId, ...unit, model, promptVersion: EXTRACT_PROMPT.version, proposed: 0, kept: 0, at }, [])
      // Its kind and never its key, which can be a file's path.
      logger.info("ingest", "extract_left", { accountId: unit.accountId, unit: kindOf(db, unit), why: "too_long" })
      return skipped("too_long")
    }
    if (!again && hasExtractionRun(db, derivationId)) return skipped("already_read")
    return { context, model, derivationId, startedAt: at }
  })
  tellOnce(seams, changed)
  return started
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
 * read: then nothing a word of it shaped is stored.
 */
function storeReading(seams: ExtractSeams, started: Started, answer: Answer, { again = false }: ExtractOptions): Skipped | Stored {
  const { db, clock, extractionModel } = seams
  const { context, model, derivationId } = started
  const { unit } = context
  if (isBeingRemoved(db, unit.accountId)) return skipped("being_removed")
  if (changedMeanwhile(db, started) || extractionModel() !== model) return skipped("superseded")
  if (!again && hasExtractionRun(db, derivationId)) return skipped("already_read")
  const reply = "text" in answer ? readExtractReply(answer.text) : undefined
  const checked = checkStatements(reply ?? { claims: [] }, context, lookupsOf(db, clock.timeZone()))
  const claims = claimsOf(checked.passed, context, derivationId)
  const at = isoTime(clock.now())
  const changed = replaceReadings(db, unit, claims, at)
  const proposed = reply?.claims.length ?? 0
  insertExtractionRun(
    db,
    { derivationId, ...unit, model, promptVersion: EXTRACT_PROMPT.version, proposed, kept: claims.length, at },
    context.sent
  )
  return { reply, checked, claims: claims.length, changed }
}

/**
 * Whether what the model was sent changed while it read: an object of it deleted, at its head or behind a newer version, or of an
 * account on its way out, or the unit in another state.
 */
function changedMeanwhile(db: Db, { context, model, derivationId, startedAt }: Started): boolean {
  if (context.sent.some((object) => isErased(db, object) || deletionReceivedSince(db, object, startedAt))) return true
  const members = unitMembers(db, context.unit).map((member) => member.eventId)
  return derivationOf(model, members) !== derivationId
}

/** Replaces every claim of a unit's stored readings by `claims` and deletes their notes; returns the keys whose facts changed. */
function replaceReadings(db: Db, unit: UnitRef, claims: readonly NewClaim[], at: string): FactKey[] {
  const earlier = unitRuns(db, unit)
  const changed = replaceReadingClaims(db, earlier, claims, at)
  deleteExtractionRuns(db, earlier)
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
function derivationOf(model: string, eventIds: readonly string[]): string {
  return extractionDerivationIdOf(EXTRACTOR_VERSION, EXTRACT_PROMPT.version, model, eventIds)
}

/** The kind of a unit that is there, for the log. */
function kindOf(db: Db, unit: UnitRef): string | null {
  return buildUnit({ key: unit.unitKey, source: unit.source, members: unitMembers(db, unit) })?.kind ?? null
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
