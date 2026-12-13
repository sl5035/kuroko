import path from "node:path"
import { RpcError, type MethodParams, type MethodResult } from "@kuroko/protocol"
import { checkLine } from "../answer/checkLine"
import { failedCheck } from "../answer/checks"
import { failureCodeOf, keptLines, shownLines, type FailureCode, type FollowUpSeams } from "../answer/engine"
import { buildEvidencePack, excerptBlock, type Excerpt } from "../answer/evidence"
import { fillFromHits, newProgress, PACK_HITS, packHits, type FastPathEnding, type HandedLine, type PackedHits } from "../answer/fastPath"
import { MOST_OPENED } from "../answer/fill"
import type { ReplyLine } from "../answer/parse"
import { segmentPack } from "../answer/segments"
import { newSlowProgress, runSlowPath, type SlowPathHooks } from "../answer/slowPath"
import { FOLLOW_UP_TOOLS } from "../answer/tools"
import { cursorSchema, type Batch, type Connector } from "../connectors/contract"
import { createFixtureConnector } from "../connectors/fixture/index"
import { forgetOtherFailures, itemKey } from "../ingest/append"
import { derivationHandlers } from "../ingest/derive"
import { isoTime } from "../ingest/encoding"
import { extractUnit, type ExtractOutcome } from "../ingest/extract"
import { EXTRACTED_UNIT_KINDS } from "../ingest/extractContext"
import { bringFactsUpToDate, factDerivationHandlers } from "../ingest/facts"
import { drain } from "../ingest/jobs"
import { syncStream } from "../ingest/sync"
import type { TopicSearch } from "../ingest/topicSearch"
import { hasUnit, unitKeyOf } from "../ingest/units"
import { judgeDecisions, type HeldSide } from "../ingest/verdict"
import type { Ranked } from "../index/ranking"
import type { Rank, RetrieveInput } from "../index/types"
import { NO_EMBEDDING_MODEL } from "../models/run"
import { ProviderError, type ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { canonicalPath, type Files } from "../platform/files"
import type { Logger } from "../platform/logger"
import { newId, type Random } from "../platform/random"
import {
  countAccountRows,
  insertAccount,
  listStreams,
  readAccount,
  readFailure,
  readStream,
  saveCursor,
  type SourceAccount
} from "../store/accounts"
import { recordReads } from "../store/answers"
import { chunksHolding, cutFromLive, unitsByAge, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { eventTimes, readPlacement } from "../store/events"
import { callsMadeFor } from "../store/modelCalls"
import { readSettings } from "../store/settings"
import { lineOf, tellAnswersChanged } from "./answers"
import { tellFactsChanged } from "./facts"
import type { ServiceHandlers } from "./rpc"

export interface DevDependencies {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /**
   * Says which embedding model is in use, so that the chunks a load cuts are queued for their vectors, embeds a timed
   * question, and asks the model that checks a line, the one that reads a unit and the one that judges two decisions.
   */
  models: ModelRunner
  /** Opens the folder a client names, as the platform's `files` does. */
  files(root: string): Files
  /** The model that serves the `extract` role now, or null while none does. */
  extractionModel(): string | null
  /** The model that serves the verdict's role now, or null while none does. */
  verdictModel(): string | null
  /** The core's search, by which a unit's decision whose question names no topic looks for one, as in the background. */
  topicSearch?: TopicSearch
  /** Tells the background work that chunks were cut, and that jobs may have been queued. */
  wake(): void
  /** Whether a pack marks an excerpt that states a decision a later written one replaced, as when omitted, unless a call says otherwise. */
  replacedDecisionMarks?: boolean
  /** Whether a pack's record of a decision lists the proposals still open after it, as when omitted, unless a call says otherwise. */
  spokenInRecords?: boolean
  /** Whether the chunks a load cuts are queued to be read for search, as those of the accounts the core runs are; not when omitted. */
  readLoadedWorkspaces?: boolean
  /** The ranking an answer's search runs, with the reasons of each hit. */
  rank(input: RetrieveInput): Promise<Ranked>
  /** What the answers' deeper searches are handed, which one run at once is handed too; without it, none can run. */
  deepSearch?: Pick<FollowUpSeams, "embedQueries" | "deepTakesTools"> & { retrieve: Rank }
}

/** How a deeper search run at once can end: as the engine's would, or failed as a provider failed it. */
type DeepEnding = FastPathEnding | { state: "failed"; reason: Exclude<FailureCode, "internal"> }

const SOURCE = "fixture"
// The end of a window that holds nothing back.
const END_OF_TIME = "9999-12-31T23:59:59.999Z"
// Who the record of what was read names for the excerpts of a line's check.
const READ_ACTOR = "dev.checkLine"

/** An entry of the pack a line is checked over: an object, with a title where several chunks hold it. */
type PackEntry = MethodParams<"dev.checkLine">["pack"][number]

/** The development methods, which a core serves only when it was started to. */
export function devHandlers({
  db,
  clock,
  random,
  logger,
  models,
  files,
  extractionModel,
  verdictModel,
  topicSearch,
  wake,
  replacedDecisionMarks,
  spokenInRecords,
  readLoadedWorkspaces,
  rank,
  deepSearch
}: DevDependencies): Pick<
  ServiceHandlers,
  | "dev.seed"
  | "dev.embedQuestion"
  | "dev.checkLine"
  | "dev.extractUnit"
  | "dev.judgeDecisions"
  | "dev.listUnits"
  | "dev.packEvidence"
  | "dev.rankEvidence"
  | "dev.deepAnswer"
  | "dev.answerCalls"
> {
  const seams = { db, clock, random, logger }
  return {
    async "dev.seed"(params, { publish, signal }) {
      const folder = await workspaceFolder(files, params.path)
      // Built here and not from the registry: a load reads every stream the folder holds, whatever an account would have chosen.
      const connector = createFixtureConnector({ files: files(folder) })
      const streams = await workspaceStreams(connector)
      const account = fixtureAccount(db, clock, folder)
      const onAnswersErased = (answerIds: string[]): void => tellAnswersChanged(publish, answerIds)
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      try {
        for (const stream of streams)
          await syncStream({ ...seams, onAnswersErased, onFactsChanged }, { account, connector, stream, signal })
        // A seed answers once everything it loaded can be searched and its items' facts are read, so neither a quiet period
        // nor a retry delay is waited out.
        const handlers = {
          ...derivationHandlers({ db, clock, models, readLoadedWorkspaces }),
          ...factDerivationHandlers({ ...seams, onFactsChanged })
        }
        await drain(seams, handlers, { ignoreDelays: true })
      } finally {
        // What a run that failed part-way has queued is left to the background work.
        wake()
      }
      const { events, chunks } = countAccountRows(db, account.id)
      const { rejected, heldBack } = await settleLeftOut(seams, connector, account.id, streams, signal)
      await forgetGoneStreams(seams, account.id, streams)
      return { accountId: account.id, streams: streams.length, events, chunks, rejected, heldBack }
    },
    "dev.embedQuestion": ({ text }) => timedEmbedding({ clock, models }, text),
    async "dev.checkLine"({ question, line: { text, cites }, pack: entries }) {
      const chunks = packedChunks(db, entries)
      const chunkIds = chunks.map((chunk) => chunk.id)
      const pack = buildEvidencePack(chunks)
      // A caller holds a line to the chunks whose ids it is answered: each has to be an excerpt of the call, and whole.
      if (pack.excerpts.length < chunks.length || pack.excerpts.some((excerpt) => excerpt.cut)) {
        throw new RpcError("invalid_params", "dev.checkLine was given a pack with no room for every excerpt whole")
      }
      const line: ReplyLine = { kind: "headline", text, excerpts: cites, screen: false, general: false, meeting: false }
      const failed = failedCheck(line, pack, false)
      if (failed !== undefined) return { outcome: "dropped", check: failed, chunks: chunkIds }
      const seqs = chunks.flatMap((chunk) => chunk.spans.map((span) => span.eventSeq))
      // The checker is sent every excerpt, not only those the line cites: what replaced a line can stand in another.
      const excerpts = segmentPack(pack, eventTimes(db, seqs))
      // Written before the excerpts leave the Mac, as an answer's are: what was read is on record whatever comes of the request.
      recordReads(db, { at: isoTime(clock.now()), actor: READ_ACTOR, purposeRef: null, chunkIds })
      // What is measured is the checker, so a line it objects to is told as taken away, not as merely unconfirmed.
      const settled = await checkLine(models, { question, above: [], line, excerpts }, { withdraw: true, budget: "asked" })
      return { outcome: "settled", ...settled, chunks: chunkIds }
    },
    async "dev.extractUnit"({ accountId, source, objectId }, { publish, signal }) {
      const placement = readPlacement(db, { accountId, source, objectId })
      if (placement === undefined) return { outcome: "skipped", why: "gone" }
      // A person is stored and never cut, so no unit holds one.
      if (!hasUnit(placement.kind)) return { outcome: "skipped", why: "not_read" }
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      const unit = { accountId, source, unitKey: unitKeyOf(placement) }
      let reading: ExtractOutcome
      try {
        const reader = { ...seams, models, extractionModel, verdictModel, topicSearch, onFactsChanged }
        reading = await extractUnit(reader, unit, { budget: "asked", again: true, signal })
      } catch (err) {
        // Refused with the code an answer that failed so is given, in the provider error's words, which name no text.
        if (err instanceof ProviderError) throw new RpcError(failureCodeOf(err), err.message)
        throw err
      }
      return devReading(reading)
    },
    async "dev.judgeDecisions"(pair, { signal }) {
      if (verdictModel() === null) return { outcome: "skipped", why: "no_model" }
      try {
        return await judgeDecisions(
          models,
          { ...pair, older: wholeLine(pair.older), newer: wholeLine(pair.newer) },
          { budget: "asked", signal }
        )
      } catch (err) {
        // Asked again, the pair may be judged: refused in the provider error's words, which name the failure and no text.
        if (err instanceof ProviderError) throw new RpcError("unavailable", err.message)
        throw err
      }
    },
    "dev.listUnits"({ accountId }) {
      if (readAccount(db, accountId) === undefined) {
        throw new RpcError("not_found", "dev.listUnits was given an account the core does not hold")
      }
      return { units: unitsByAge(db, accountId, EXTRACTED_UNIT_KINDS) }
    },
    "dev.packEvidence"(params, { publish }) {
      const { hits, legs } = params
      if (hits.length > PACK_HITS) {
        throw new RpcError(
          "invalid_params",
          `dev.packEvidence was given ${hits.length} hits, more than the ${PACK_HITS} a pack is built from`
        )
      }
      // Sent twice, a chunk would be two excerpts with one text: no search answers one hit twice.
      if (new Set(hits.map((hit) => hit.chunkId)).size < hits.length) {
        throw new RpcError("invalid_params", "dev.packEvidence was given one hit twice")
      }
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      const bringUpToDate = (subjectId: string): void => bringFactsUpToDate({ db, clock, logger, onFactsChanged }, subjectId)
      const withdraw = readSettings(db, logger)["answer.withdraw"]
      const marks = params.replacedDecisionMarks ?? replacedDecisionMarks
      const proposals = params.spokenInRecords ?? spokenInRecords
      const packSeams = { db, clock, bringUpToDate, replacedDecisionMarks: marks, spokenInRecords: proposals }
      // No meeting asks: a record cited as a meeting's chunk joins as it would for a question typed outside one.
      const options = { withdraw, meetingId: undefined, mostExcerpts: params.mostExcerpts }
      return devPack(hits, packHits(packSeams, { hits, legs }, options, newProgress()))
    },
    async "dev.rankEvidence"({ question }, { signal }) {
      const ranked = await rank({ query: question, limit: MOST_OPENED, budget: "asked", signal })
      const { pack, opened, stale } = fillFromHits(db, ranked, readSettings(db, logger)["answer.withdraw"])
      const hits = ranked.hits.map(({ chunkId, found, named, settled, own, note, score, reserved }, place) => {
        return { chunkId, rank: place + 1, found, named, settled, own, note, score, reserved }
      })
      const shown = pack.excerpts.map((excerpt) => excerpt.chunk.id)
      return { hits, legs: ranked.legs, shown, opened, stale, rankMs: ranked.rankMs }
    },
    async "dev.deepAnswer"({ question, tools }, { publish, signal }) {
      const answerId = newId(clock, random)
      const slow = newSlowProgress(clock.monotonic())
      const progress = newProgress()
      let lines: HandedLine[] = []
      const ended = (ending: DeepEnding): MethodResult<"dev.deepAnswer"> => {
        const { text, checks, citations } = keptLines(lines, progress.pack)
        return {
          answerId,
          state: ending.state,
          reason: ending.state === "not_recorded" ? ending.reason : null,
          error: ending.state === "failed" ? ending.reason : null,
          lines: shownLines(text, checks).map(lineOf),
          citations: citations.map(({ n, chunkId, source }) => ({ n, chunkId, source })),
          trail: slow.trail,
          calls: callsMadeFor(db, answerId),
          ms: clock.monotonic() - slow.startedAt
        }
      }
      if (deepSearch === undefined || !deepSearch.deepTakesTools()) return ended({ state: "not_recorded", reason: "deep_unavailable" })
      progress.withdraw = readSettings(db, logger)["answer.withdraw"]
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged(publish, subjectIds)
      const bringUpToDate = (subjectId: string): void => bringFactsUpToDate({ db, clock, logger, onFactsChanged }, subjectId)
      const offered = FOLLOW_UP_TOOLS.filter(({ definition }) => tools.some((name) => name === definition.name))
      const seams = { db, clock, logger, runner: models, ...deepSearch, bringUpToDate, tools: offered }
      const done = new AbortController()
      const request = {
        answerId,
        question,
        budget: "asked",
        signal: AbortSignal.any([signal, done.signal]),
        askedAt: isoTime(clock.now())
      } as const
      const hooks: SlowPathHooks = {
        state: () => {},
        line: (line) => void lines.push(line),
        settled(n, { state, reason }) {
          lines = lines.map((line) => (line.n === n ? { ...line, state, reason } : line))
        },
        step: () => {}
      }
      let ending: DeepEnding
      try {
        ending = await runSlowPath(seams, request, progress, slow, hooks)
      } catch (err) {
        const failure = failureCodeOf(err)
        // A caller that has gone hears of nothing, and a failure of the core's own fails the call as any other method's does.
        if (signal.aborted || failure === "internal") throw err
        ending = { state: "failed", reason: failure }
      } finally {
        // The checks still under way are of no use to a run that has ended.
        done.abort()
      }
      return ended(ending)
    },
    "dev.answerCalls": ({ answerId }) => ({ calls: callsMadeFor(db, answerId) })
  }
}

/** What a developer's call is told of a pack: each excerpt as the model reads it, and each hit that was not packed, with why. */
function devPack(hits: readonly { chunkId: string }[], { pack, current, nothing }: PackedHits): MethodResult<"dev.packEvidence"> {
  const excerpts = pack.excerpts.map((excerpt) => {
    const { n, chunk, label, text, cut } = excerpt
    const kind = excerpt.record === undefined ? "hit" : excerpt.objects === undefined ? "item_record" : "topic_record"
    return { n, kind, chunkId: chunk.id, label, marks: marksOf(excerpt), text, cut } as const
  })
  const packed = new Set(excerpts.flatMap(({ kind, chunkId }) => (kind === "hit" ? [chunkId] : [])))
  const live = new Set(current.map((chunk) => chunk.id))
  const dropped = hits.flatMap(({ chunkId }) => {
    if (packed.has(chunkId)) return []
    // A current hit left out of a pack of the others came after where it ended: its most excerpts, a chunk cut short, or no room.
    return [{ chunkId, why: live.has(chunkId) ? (nothing ?? "no_room") : "changed" } as const]
  })
  return { excerpts, evidence: pack.text, dropped }
}

/** What the label line a model reads of an excerpt adds after its number and its label: the marks the fast path writes there. */
function marksOf(excerpt: Excerpt): string {
  const [labelLine = ""] = excerptBlock(excerpt).split("\n", 1)
  const opening = `[E${excerpt.n}] ${excerpt.label}`
  if (!labelLine.startsWith(opening)) throw new KurokoError("an excerpt's label line does not open with its number and its label")
  return labelLine.slice(opening.length)
}

/** A side of a pair a developer sends, whose line states its one decision: the decision is the whole line. */
function wholeLine({ line, day }: MethodParams<"dev.judgeDecisions">["older"]): HeldSide {
  return { line, day, quote: { start: 0, end: line.length } }
}

/** What a developer's call is told of a reading: each passed statement's item by its key, and its value as code read it. */
function devReading(reading: ExtractOutcome): MethodResult<"dev.extractUnit"> {
  switch (reading.outcome) {
    case "read": {
      const { proposed, passed, stored, dropped } = reading
      const statements = passed.map(({ line, speechAct, subject, predicate, value }) => ({
        line,
        speechAct,
        subject: "item" in subject ? subject.item.key : null,
        predicate,
        value: value.shown
      }))
      return { outcome: "read", proposed, passed: statements, stored, dropped }
    }
    case "unanswered":
      return { outcome: "unanswered", why: reading.why }
    case "skipped":
      // Read again whatever its state, a unit is never found already read: only the type cannot say so.
      if (reading.why === "already_read") throw new KurokoError("a unit read again was found already read")
      return { outcome: "skipped", why: reading.why }
  }
}

/**
 * Embeds a question in one try, so that its time is one request's and never a failed one's and a wait's besides. A provider's
 * failure is refused with the code an answer that failed so is given, in the provider error's words, which name no text.
 */
async function timedEmbedding(
  { clock, models }: { clock: Clock; models: ModelRunner },
  text: string
): Promise<MethodResult<"dev.embedQuestion">> {
  // Read in the same turn as the call, so that the model named is the one the question is sent to.
  const embedding = models.embedding()
  if (embedding === null) throw new RpcError("not_configured", NO_EMBEDDING_MODEL)
  const started = clock.monotonic()
  let vectors: Float32Array[]
  try {
    vectors = await models.embed([text], "query", { once: true, budget: "asked" })
  } catch (err) {
    if (err instanceof ProviderError) throw new RpcError(failureCodeOf(err), err.message)
    throw err
  }
  const ms = clock.monotonic() - started
  const [vector] = vectors
  // One text has one vector, as the provider's adapter makes sure: only the type cannot say so.
  if (vector === undefined) throw new KurokoError("the embedding model gave the question no vector")
  return { model: embedding.model, dimensions: vector.length, ms }
}

/**
 * The folder a path names, by its one path on disk, so that a folder is the same workspace however its path was written;
 * throws RpcError `not_found` when no folder is there.
 */
async function workspaceFolder(files: (root: string) => Files, given: string): Promise<string> {
  const written = path.resolve(given)
  if ((await files(written).stat("."))?.isDirectory !== true) throw new RpcError("not_found", "dev.seed was given a path that is no folder")
  return canonicalPath(written)
}

/** The streams of a workspace folder, or throws RpcError `not_found` when it has none. */
async function workspaceStreams(connector: Connector): Promise<string[]> {
  const streams = await connector.streams()
  if (streams.length > 0) return streams
  throw new RpcError("not_found", "the folder holds no stream to load: a stream is a file named <stream>.jsonl")
}

/**
 * Counts what the streams hold that the account does not, in their files as they are and not in what one load happened to
 * read: a folder never put right is told of each time. The failures recorded for what the files no longer hold are forgotten.
 */
async function settleLeftOut(
  { db, clock }: { db: Db; clock: Clock },
  connector: Connector,
  accountId: string,
  streams: string[],
  signal: AbortSignal
): Promise<{ rejected: number; heldBack: number }> {
  const left = { rejected: 0, heldBack: 0 }
  for (const stream of streams) {
    const { cursor = null, windowEnd = null } = readStream(db, { accountId, stream }) ?? {}
    // What a load has read of a stream runs from its start to the end of the load's window: there a line that is no event was left out.
    const rejected = new Set<string>()
    if (windowEnd !== null) {
      for await (const { events, failures } of givingWay(clock, connector.sync(stream, null, { end: windowEnd }, signal))) {
        for (const failure of failures) rejected.add(itemKey(failure))
        // An event whose item still fails is one the log refused: an item whose event was stored has no failure left.
        for (const event of events) {
          const { source, kind, objectId } = event
          if (readFailure(db, { accountId, stream, source, kind, objectId }) !== undefined) rejected.add(itemKey(event))
        }
      }
      // A failure recorded for a line that has gone, moved or been put right is over, and no event of its object would ever end it.
      await forgetOtherFailures({ db, clock }, { accountId, stream }, rejected)
    }
    left.rejected += rejected.size
    // What it held back runs on from the cursor: from the stream's first event dated after now.
    for await (const { events } of givingWay(clock, connector.sync(stream, cursorSchema.parse(cursor), { end: END_OF_TIME }, signal))) {
      left.heldBack += events.length
    }
  }
  return left
}

/**
 * Forgets what was recorded against the streams whose files are gone from the folder: nothing reads them any more, so nothing
 * else would end their failures. Their cursors go back to the start, so that a file that comes back is read afresh.
 */
async function forgetGoneStreams({ db, clock }: { db: Db; clock: Clock }, accountId: string, streams: string[]): Promise<void> {
  for (const { stream, cursor, windowEnd } of listStreams(db, accountId)) {
    if (streams.includes(stream)) continue
    // The cursor first: cut short after it, the next load still finds the failures to forget.
    if (cursor !== null && windowEnd !== null) saveCursor(db, { accountId, stream }, { cursor: null, windowEnd, at: isoTime(clock.now()) })
    await forgetOtherFailures({ db, clock }, { accountId, stream }, new Set())
  }
}

/** Batches that are read to be counted and not stored: the event loop gets its turn after each all the same, as in a load. */
async function* givingWay(clock: Clock, batches: AsyncIterable<Batch>): AsyncGenerator<Batch> {
  for await (const batch of batches) {
    yield batch
    await clock.turn()
  }
}

/**
 * The account a workspace folder is loaded into, made when the folder is first loaded. Its id comes from the folder's
 * name alone, so the same workspace gives the same ids wherever its folder lies and however often it is loaded.
 */
function fixtureAccount(db: Db, clock: Clock, folder: string): SourceAccount {
  const name = path.basename(folder)
  const account: SourceAccount = {
    id: `${SOURCE}-${name}`,
    source: SOURCE,
    label: name,
    config: { path: folder },
    status: "connected",
    createdAt: isoTime(clock.now())
  }
  const existing = readAccount(db, account.id)
  if (existing === undefined) {
    insertAccount(db, account)
    return account
  }
  // The cursors of the folder loaded first say nothing of another folder's files, whatever the two are called.
  if (JSON.stringify(existing.config) !== JSON.stringify(account.config)) {
    throw new RpcError("conflict", `account ${account.id} already holds another folder of that name`)
  }
  // An account on its way out takes nothing more; the folder becomes a new account once that one is gone.
  if (existing.status === "disconnected") {
    throw new RpcError("conflict", `account ${account.id} is being removed: load the folder again once it is gone`)
  }
  return existing
}

/**
 * The one chunk each entry of a pack names, in the pack's order. Throws the RpcError for an entry that names no chunk, or
 * several, and for two entries that name one: sent twice, a chunk would be two excerpts with one text.
 */
function packedChunks(db: Db, entries: readonly PackEntry[]): ChunkRow[] {
  const chunks = entries.map((entry, index) => {
    const [chunk, ...others] = chunksHolding(db, entry).filter((held) => entry.title === undefined || held.title === entry.title)
    // An entry is told by its place in the pack: what it names is the caller's text, which no message repeats.
    if (others.length > 0) throw new RpcError("conflict", `dev.checkLine was given a pack whose entry ${index + 1} names several chunks`)
    // A chunk not yet cut again still says what its source has deleted or replaced since: to a pack it is gone already, as to an answer.
    if (chunk === undefined || !cutFromLive(db, chunk)) {
      throw new RpcError("not_found", `dev.checkLine was given a pack whose entry ${index + 1} names no chunk`)
    }
    return chunk
  })
  if (new Set(chunks.map((chunk) => chunk.id)).size < chunks.length) {
    throw new RpcError("invalid_params", "dev.checkLine was given a pack that names one chunk twice")
  }
  return chunks
}
