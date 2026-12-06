import path from "node:path"
import { RpcError, type MethodParams, type MethodResult } from "@kuroko/protocol"
import { failedCheck } from "../answer/checks"
import { buildClaimRequest, CLAIM_UNAVAILABLE, readClaimReply, settleClaim, type ClaimReply } from "../answer/claimCheck"
import { failureCodeOf } from "../answer/engine"
import { buildEvidencePack } from "../answer/evidence"
import { cutFromLive } from "../answer/fastPath"
import type { ReplyLine } from "../answer/parse"
import { segmentPack } from "../answer/segments"
import { cursorSchema, type Batch, type Connector } from "../connectors/contract"
import { createFixtureConnector } from "../connectors/fixture/index"
import { forgetOtherFailures, itemKey } from "../ingest/append"
import { derivationHandlers } from "../ingest/derive"
import { isoTime } from "../ingest/encoding"
import { drain } from "../ingest/jobs"
import { syncStream } from "../ingest/sync"
import { NO_EMBEDDING_MODEL } from "../models/run"
import { ProviderError, type ModelRunner, type RoleRequest } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import { canonicalPath, type Files } from "../platform/files"
import type { Logger } from "../platform/logger"
import type { Random } from "../platform/random"
import { countAccountRows, insertAccount, listStreams, readAccount, readStream, saveCursor, type SourceAccount } from "../store/accounts"
import { recordReads } from "../store/answers"
import { chunksHolding, type ChunkRow } from "../store/chunks"
import type { Db } from "../store/database"
import { eventTimes } from "../store/events"
import { tellAnswersChanged } from "./answers"
import type { ServiceHandlers } from "./rpc"

export interface DevDependencies {
  db: Db
  clock: Clock
  random: Random
  logger: Logger
  /**
   * Says which embedding model is in use, so that the chunks a load cuts are queued for their vectors, embeds a timed
   * question and asks the model that checks a line.
   */
  models: ModelRunner
  /** Opens the folder a client names, as the platform's `files` does. */
  files(root: string): Files
  /** Tells the background work that chunks were cut, and that jobs may have been queued. */
  wake(): void
}

const SOURCE = "fixture"
// The end of a window that holds nothing back.
const END_OF_TIME = "9999-12-31T23:59:59.999Z"
// Who the record of what was read names for the excerpts of a line's check.
const READ_ACTOR = "dev.checkLine"
// What ends a line for whoever reads it.
const LINE_END = /[\n\r\f\v\u2028\u2029]/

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
  wake
}: DevDependencies): Pick<ServiceHandlers, "dev.seed" | "dev.embedQuestion" | "dev.checkLine"> {
  const seams = { db, clock, random, logger }
  return {
    async "dev.seed"(params, { publish, signal }) {
      const folder = await workspaceFolder(files, params.path)
      // Built here and not from the registry: a load reads every stream the folder holds, whatever an account would have chosen.
      const connector = createFixtureConnector({ files: files(folder) })
      const streams = await workspaceStreams(connector)
      const account = fixtureAccount(db, clock, folder)
      const onAnswersErased = (answerIds: string[]): void => tellAnswersChanged(publish, answerIds)
      try {
        for (const stream of streams) await syncStream({ ...seams, onAnswersErased }, { account, connector, stream, signal })
        // A seed answers once everything it loaded can be searched, so neither a quiet period nor a retry delay is waited out.
        await drain(seams, derivationHandlers({ db, clock, models }), { ignoreDelays: true })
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
      // An answer's line is on one line. A break in one written by hand would open a line of its own in what the checker reads.
      if (LINE_END.test(text)) throw new RpcError("invalid_params", "dev.checkLine was given a line with a line break in it")
      const chunks = packedChunks(db, entries)
      const chunkIds = chunks.map((chunk) => chunk.id)
      const pack = buildEvidencePack(chunks)
      // A caller holds a line to the chunks whose ids it is answered: each has to be an excerpt of the call, and whole.
      if (pack.excerpts.length < chunks.length || pack.excerpts.some((excerpt) => excerpt.cut)) {
        throw new RpcError("invalid_params", "dev.checkLine was given a pack with no room for every excerpt whole")
      }
      const line: ReplyLine = { kind: "headline", text, excerpts: cites, screen: false }
      const failed = failedCheck(line, pack, false)
      if (failed !== undefined) return { outcome: "dropped", check: failed, chunks: chunkIds }
      const seqs = chunks.flatMap((chunk) => chunk.spans.map((span) => span.eventSeq))
      // The checker is sent every excerpt, not only those the line cites: what replaced a line can stand in another.
      const excerpts = segmentPack(pack, eventTimes(db, seqs))
      // Written before the excerpts leave the Mac, as an answer's are: what was read is on record whatever comes of the request.
      recordReads(db, { at: isoTime(clock.now()), actor: READ_ACTOR, purposeRef: null, chunkIds })
      const reply = await checkerReply(models, buildClaimRequest({ question, above: [], line, excerpts }))
      // What is measured is the checker, so a line it objects to is told as taken away, not as merely unconfirmed.
      const settled = reply === undefined ? CLAIM_UNAVAILABLE : settleClaim(line, excerpts, reply, { withdraw: true })
      return { outcome: "settled", ...settled, chunks: chunkIds }
    }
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
    vectors = await models.embed([text], "query", { once: true })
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
      for await (const { failures } of givingWay(clock, connector.sync(stream, null, { end: windowEnd }, signal))) {
        for (const failure of failures) rejected.add(itemKey(failure))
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

/**
 * The checker's reply to a request, or undefined when there is none to read: the call failed, the reply was cut off, or it
 * is no verdict. Whatever else goes wrong is thrown on, as is the refusal of a role that no key serves.
 */
async function checkerReply(models: ModelRunner, request: RoleRequest): Promise<ClaimReply | undefined> {
  let text = ""
  let complete = false
  try {
    for await (const event of models.stream("classify", request)) {
      if (event.type === "text") text += event.text
      else complete = event.stop === "complete"
    }
  } catch (err) {
    // A call that failed is a check without a verdict, not a failure of the method: the meter keeps how the call ended.
    if (err instanceof ProviderError) return undefined
    throw err
  }
  // A reply that ran into its limit of tokens was cut off, and is not read even where what came of it parses.
  return complete ? readClaimReply(text) : undefined
}
