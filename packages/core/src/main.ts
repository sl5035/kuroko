import path from "node:path"
import { type Client, RpcError } from "@kuroko/protocol"
import packageJson from "../package.json"
import { connectCore } from "./client/index"
import { createAccessTokens } from "./connectors/google/token"
import { CONNECTORS, type ConnectorRegistry } from "./connectors/registry"
import { createRanker } from "./index/ranking"
import { createQueryEmbedder, createRetriever } from "./index/retrieval"
import type { Candidates } from "./ingest/accounts"
import { calendarHandlers, releaseGoogleGrant, requestCalendarRead, settleCalendar } from "./ingest/calendar"
import { CHECK_JOB, checkHandlers } from "./ingest/check"
import { derivationHandlers } from "./ingest/derive"
import { DISCONNECT_JOB, disconnectHandlers, resumeRemovals } from "./ingest/disconnect"
import { isoTime } from "./ingest/encoding"
import { EXTRACT_JOB, extractionAfterCut, extractionHandlers, servingExtractionModel, servingRoleModel } from "./ingest/extract"
import { bringFactsUpToDate, enqueueFactsOwed, factDerivationHandlers } from "./ingest/facts"
import { createFolderWatches } from "./ingest/folderWatches"
import { NOTE_JOB, NOTE_VERSION, noteHandlers, notesMayWait, queueAllChunksOwedNotes, retryFailedReadings } from "./ingest/notes"
import { pruneHandlers, queuePruneIfDue, startPruneLooks } from "./ingest/prune"
import { refetchHandlers } from "./ingest/refetch"
import { onSchedule, queueDailyCheck, queueReads } from "./ingest/schedule"
import { createSourceHosts } from "./ingest/sourceHosts"
import { sweepHandlers, sweepNow } from "./ingest/sweep"
import { createAccountStops, isRead, syncHandlers, type SyncJobSeams } from "./ingest/syncJob"
import { TRUNCATE_LOG_JOB, truncateLogSoon, truncationHandlers } from "./ingest/truncate"
import { VERDICT_ROLE } from "./ingest/verdictPrompt"
import { STT_PROVIDERS } from "./live/stt/index"
import { createAnthropicProvider } from "./models/anthropic"
import { createBudget, type Budget } from "./models/budget"
import { withCassette, type Cassette } from "./models/cassette"
import { CATALOG, costOf } from "./models/catalog"
import { servingModel } from "./models/config"
import { createOpenAiProvider } from "./models/openai"
import { createProviderRegistry, type ProviderAdapters } from "./models/registry"
import { createModelRunner } from "./models/run"
import { type ModelRole, type ModelRunner, TAKES_TOOLS } from "./models/types"
import { type Cancel, type Clock, systemClock } from "./platform/clock"
import { errorCode } from "./platform/errors"
import { HomeInUseError, type HomeLock, lockHome } from "./platform/homeLock"
import { createPlatform, type Platform } from "./platform/index"
import { errorFields, type Logger } from "./platform/logger"
import { homePaths, prepareHome, type HomePaths } from "./platform/paths"
import { inertTimeMachine } from "./platform/timeMachine"
import { clearStaleSocket, listenUnixSocket } from "./platform/unixSocket"
import { type Answers, createAnswers, tellAnswersChanged } from "./server/answers"
import { createBackups } from "./server/backups"
import { createEmbeddingWork, EMBED_JOB, followedBy } from "./server/embedding"
import { tellFactsChanged } from "./server/facts"
import { createHandlers } from "./server/handlers"
import { createKeytermSource } from "./server/keyterms"
import { createMeetingCalendar } from "./server/meetingCalendar"
import { createMeetingLog, type MeetingLog } from "./server/meetingLog"
import { createCoreQuestionWatch } from "./server/questions"
import { createRpcServer, type RpcServer } from "./server/rpc"
import { createScheduler, NOTHING_HELD } from "./server/scheduler"
import { createSessionService } from "./server/session"
import { chooseStt, type SttProviderTable } from "./server/stt"
import { createCoreSuggestions } from "./server/suggestions"
import {
  correctVectorTimes,
  deleteUnshownLeftovers,
  eraseUnshownAnswers,
  failRunningAnswers,
  finishRestore,
  listAccounts,
  markErased,
  MIGRATIONS,
  openDatabase,
  openStore,
  readAccountState,
  readSettings,
  removeOrphanVectors,
  restartUnavailableWaits,
  RestoreRefusedError,
  schemaVersion,
  settleOwed,
  settleRestore,
  swapInBackup,
  undoRestore,
  unfinishedMeetings,
  type Db,
  type RestoreRequest
} from "./store/index"
import { deleteUnkeptLeftovers } from "./store/meetings"

export interface StartCoreOptions {
  /** The data folder; it is created when missing, and a relative path is resolved against the working directory. */
  home: string
  /** Seams to use in place of the real ones. */
  platform?: Partial<Platform>
  /** The sqlite-vec library to load: undefined finds the installed package's, null loads none. */
  vecExtensionPath?: string | null
  /** What `hello` and `health` report; the package's own version when omitted. */
  coreVersion?: string
  /** Whether the core serves the methods the protocol marks as development ones; when omitted it does not. */
  devMethods?: boolean
  /** The file the core's worker threads are started from; with none, no task runs in a thread and each answers `unavailable`. */
  workerScript?: string
  /** The speech-to-text providers a session may use, in place of the real ones. */
  sttProviders?: SttProviderTable
  /** What builds each model provider's client, in place of the adapters that reach the providers; a test puts its doubles here. */
  adapters?: ProviderAdapters
  /** What builds each source's connector, in place of the registry of the real ones; a test puts a scripted source here. */
  connectors?: ConnectorRegistry
  /**
   * Has every call to a model provider recorded, or answered from a recording with no provider reached. A recording holds
   * prompts and replies whole: it is for tests and evaluation runs over made-up data, and neither the app nor the command line sets it.
   */
  cassette?: Cassette
  /**
   * Whether the core keeps its backups, daily and after each erasure with the file rewritten first: a core that runs until it is
   * stopped does, and one started for a command or a test does not unless told.
   */
  backups?: boolean
  /** A backup to put in place of the database before the store opens; refused, with nothing changed, unless it passes its checks. */
  restore?: RestoreRequest
  /**
   * Whether the core has tmutil keep its folders out of Time Machine, as it does when this is omitted: false hands it a Time Machine
   * that runs nothing, whatever its platform brings, which a run from the source tree asks for so that the tests of the whole app run none.
   */
  tmutil?: boolean
  /**
   * Whether `dev.packEvidence` marks an excerpt that states a decision a later written one replaced, as it does when omitted; an answer
   * marks none.
   */
  replacedDecisionMarks?: boolean
  /** Whether a decision whose question names no topic is looked for by search, as when omitted: false, for an evaluation, by name alone. */
  topicsByMeaning?: boolean
  /** Evaluation only: false lists no open proposal in a decision's record, and gives none while one is open; true when omitted. */
  spokenInRecords?: boolean
  /** Evaluation only: true has a loaded workspace's chunks read for search, as those of the accounts the core runs are; false when omitted. */
  readLoadedWorkspaces?: boolean
}

/** A running core. */
export interface Core {
  paths: HomePaths
  socketPath: string
  /** Stops the core and returns `stopped`; calling it again changes nothing. */
  stop(): Promise<void>
  /** Settles once the core has stopped, whoever asked it to; rejects if something could not be closed. */
  stopped: Promise<void>
}

interface Parts {
  paths: HomePaths
  lock: HomeLock
  platform: ReturnType<typeof createPlatform>
  db: Db
  /** `clock.monotonic()` at the moment the core started. */
  startedAt: number
  coreVersion: string
  devMethods: boolean
  /** Whether the core was given a file to start its worker threads from. */
  workerScript: boolean
  sttProviders: SttProviderTable
  adapters: ProviderAdapters
  connectors: ConnectorRegistry
  keepsBackups: boolean
  /** Whether the start put a backup in place of the database: one it was asked to restore, or one a start cut short had swapped in. */
  restored: boolean
  replacedDecisionMarks: boolean
  /** Whether a reading looks a decision whose question names no topic up by search. */
  topicsByMeaning: boolean
  spokenInRecords: boolean
  readLoadedWorkspaces: boolean
}

/** A backup swapped in for the database, on which no open of the store has succeeded yet. */
interface Swap {
  /** The folder that holds the database and side files it replaced. */
  replaced: string
  /** What this start was asked to restore; none for a swap that an earlier start left. */
  request?: RestoreRequest
}

export interface UseCoreOptions extends StartCoreOptions {
  /** The name the connection to the core says hello under. */
  client: string
  /**
   * Ends the use when it aborts: the connection is closed, which fails every call still waiting on it, nothing is tried
   * again, and a core that was started for the use is stopped before `withCore` rejects.
   */
  signal?: AbortSignal
}

const SCOPE = "core"
// The one place that names the adapters: every call to a provider goes through the one built here, on the Http seam's fetch.
const ADAPTERS: ProviderAdapters = { openai: createOpenAiProvider, anthropic: createAnthropicProvider }
// What an answer failed with when the core that was working it out died before it had ended.
const INTERRUPTED = "interrupted"
// How often `withCore` tries while another core takes the folder up or gives it up, and how long it waits between two tries.
const HANDOVER_TRIES = 50
const HANDOVER_WAIT_MS = 100
// Each kind of job that calls a model unasked, with the role whose model it calls. A gone unit's job calls none, and is never held.
const UNPROMPTED_JOBS = [
  { kind: EMBED_JOB, role: "embed" },
  { kind: EXTRACT_JOB, role: "extract" },
  { kind: NOTE_JOB, role: "extract" }
] as const satisfies readonly { kind: string; role: ModelRole }[]
// A swap that an earlier start made waits for an open to confirm or undo it, which any start does before it serves.
const RESTORE_CUT_SHORT =
  "a restore that was cut short has to be settled first: start Kuroko or run `kuroko status` once, then restore again"

/**
 * Runs `use` against the core serving a data folder or one started here for the call, handing it the caller's clock and which of the two.
 * A core starting or stopping there is waited for and `use` runs again: past what cannot be done twice it must let no `unavailable` out.
 */
export async function withCore<T>(
  options: UseCoreOptions,
  use: (client: Client, clock: Clock, started: boolean) => Promise<T>
): Promise<T> {
  const clock = options.platform?.clock ?? systemClock()
  for (let tries = 1; ; tries++) {
    try {
      return await useOrStart(options, (client, started) => use(client, clock, started))
    } catch (err) {
      // A use that was told to end has lost its connection to that, and not to a core that will serve again.
      if (tries === HANDOVER_TRIES || options.signal?.aborted === true || !isHandover(err)) throw err
      await clock.sleep(HANDOVER_WAIT_MS, options.signal)
    }
  }
}

async function useOrStart<T>(
  { client, signal, ...start }: UseCoreOptions,
  use: (client: Client, started: boolean) => Promise<T>
): Promise<T> {
  signal?.throwIfAborted()
  const served = await connectIfServed(homePaths(path.resolve(start.home)).socket, client)
  if (served !== undefined) return closingAfter(served, (found) => use(found, false), signal)
  const core = await startCore(start)
  try {
    return await closingAfter(await connectCore({ socketPath: core.socketPath, client }), (own) => use(own, true), signal)
  } finally {
    await core.stop()
  }
}

async function connectIfServed(socketPath: string, client: string): Promise<Client | undefined> {
  try {
    return await connectCore({ socketPath, client })
  } catch (err) {
    const code = errorCode(err)
    // No socket file, or one that nothing serves: no core is serving this data folder.
    if (code === "ENOENT" || code === "ECONNREFUSED") return undefined
    throw err
  }
}

async function closingAfter<T>(client: Client, use: (client: Client) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const leave = (): void => client.close()
  signal?.addEventListener("abort", leave, { once: true })
  try {
    signal?.throwIfAborted()
    return await use(client)
  } finally {
    signal?.removeEventListener("abort", leave)
    client.close()
  }
}

/**
 * Whether a failure is what a core in the middle of starting or stopping looks like from outside: it owns the folder
 * and serves no socket yet, or it cut a connection off before the call on it was answered.
 */
function isHandover(err: unknown): boolean {
  const code = errorCode(err)
  // What the system reports for a connection that the other side cut off while it was being made.
  const cutOff = code === "ECONNRESET" || code === "EPIPE"
  return cutOff || err instanceof HomeInUseError || (err instanceof RpcError && err.code === "unavailable")
}

/**
 * Starts a core on a data folder: takes the folder's lock, opens and migrates the database, then serves the folder's socket.
 * Rejects with HomeInUseError when a running core owns the folder, having changed nothing in it.
 */
export async function startCore(options: StartCoreOptions): Promise<Core> {
  const paths = homePaths(path.resolve(options.home))
  prepareHome(paths)
  // Taken before the log, the database or the socket is touched, and held until all three are closed again.
  const lock = lockHome(paths)
  try {
    // Asked before the store is opened: whatever answers there is using this folder, lock or no lock.
    await clearStaleSocket(paths.socket)
    return await open(paths, lock, options)
  } catch (err) {
    lock.release()
    throw err
  }
}

/** Opens the log and the store of a folder whose lock is held, and serves them. */
async function open(paths: HomePaths, lock: HomeLock, options: StartCoreOptions): Promise<Core> {
  const overrides = options.tmutil === false ? { ...options.platform, timeMachine: inertTimeMachine() } : options.platform
  const platform = createPlatform({ paths, overrides, workerScript: options.workerScript })
  const { clock, logger } = platform
  const startedAt = clock.monotonic()
  let db: Db | undefined
  try {
    const swap = swapBeforeOpening(paths, options.restore, platform)
    const opened = openOrUndo(paths, swap, { clock, logger, vecExtensionPath: options.vecExtensionPath })
    db = opened.db
    // Before anything is served: once a core has served on the swap, putting back what it replaced would lose that work.
    if (swap !== undefined) finishRestore(swap.replaced, logger)
    // Marked once the store is open: the schema they were erased under may have had no record to mark them in.
    if (opened.erased > 0) markErased(db, isoTime(clock.now()))
    if (swap !== undefined) {
      // Owed no more only when the backup's file was rewritten after its newest erasure, and this open marked none since.
      settleOwed(db)
      if (swap.request === undefined) logger.info(SCOPE, "restore_settled", { outcome: "finished" })
      else logger.info(SCOPE, "restored", { schemaVersion: opened.schemaVersion, forced: swap.request.force })
    }
    const {
      coreVersion = packageJson.version,
      devMethods = false,
      sttProviders = STT_PROVIDERS,
      adapters = ADAPTERS,
      connectors = CONNECTORS,
      cassette,
      backups = false,
      replacedDecisionMarks = true,
      topicsByMeaning = true,
      spokenInRecords = true,
      readLoadedWorkspaces = false
    } = options
    return await serve({
      paths,
      lock,
      platform,
      db,
      startedAt,
      coreVersion,
      devMethods,
      workerScript: options.workerScript !== undefined,
      sttProviders,
      adapters: withCassette(adapters, cassette),
      connectors,
      keepsBackups: backups,
      restored: swap !== undefined,
      replacedDecisionMarks,
      topicsByMeaning,
      spokenInRecords,
      readLoadedWorkspaces
    })
  } catch (err) {
    db?.close()
    // The start failure is the error to report; a log that cannot be written out on the way adds nothing to it.
    await platform.close().catch(() => {})
    throw err
  }
}

/**
 * Settles what a restore cut short left, then swaps in the backup this start was asked to restore. Returns the swap on which no
 * open has succeeded yet, this start's or one an earlier start left; a restore asked for while such a swap waits is refused.
 */
function swapBeforeOpening(
  paths: HomePaths,
  request: RestoreRequest | undefined,
  { clock, logger }: Pick<Platform, "clock" | "logger">
): Swap | undefined {
  const settled = settleRestore(paths, logger)
  if (request === undefined) return settled === undefined ? undefined : { replaced: settled }
  // A second swap would leave two folders of what was replaced, and a start could no longer tell which one to put back.
  if (settled !== undefined) throw new RestoreRefusedError(RESTORE_CUT_SHORT)
  return { replaced: swapInBackup(paths, request, { clock, logger, newestVersion: MIGRATIONS.length }), request }
}

/**
 * Opens the store, having erased what the meetings not to be kept left, and gives the schema it found before migrating: a restored
 * backup's own. A swap whose open fails is undone, which loses nothing: no core has served on it.
 */
function openOrUndo(
  paths: HomePaths,
  swap: Swap | undefined,
  { clock, logger, vecExtensionPath }: Pick<Platform, "clock" | "logger"> & Pick<StartCoreOptions, "vecExtensionPath">
): { db: Db; erased: number; schemaVersion: number } {
  try {
    const found = eraseUnkeptBeforeCopy(paths, logger)
    return { db: openStore({ paths, clock, logger, vecExtensionPath }), ...found }
  } catch (err) {
    if (swap !== undefined) {
      undoRestore(paths, swap.replaced)
      // A restore asked for at this start hears of its failure from the error.
      if (swap.request === undefined) logger.info(SCOPE, "restore_settled", { outcome: "undone" })
    }
    throw err
  }
}

/**
 * Erases what a process that died left of the meetings not to be kept and of the answers it never showed, in a database about to be
 * migrated. A migration runs behind a copy: erased only once the store is open, either would stay in it.
 */
function eraseUnkeptBeforeCopy(paths: HomePaths, logger: Logger): { erased: number; schemaVersion: number } {
  const db = openDatabase({ file: paths.dbFile, vecExtensionPath: null, logger })
  try {
    const version = schemaVersion(db)
    if (version >= MIGRATIONS.length) return { erased: 0, schemaVersion: version }
    const erased = deleteUnkeptLeftovers(db)
    if (erased > 0) logger.info(SCOPE, "unkept_meetings_erased", { meetings: erased })
    const answers = deleteUnshownLeftovers(db)
    if (answers > 0) logger.info("answer", "unshown_erased", { answers })
    return { erased: erased + answers, schemaVersion: version }
  } finally {
    db.close()
  }
}

/**
 * Builds what a core holds a meeting with, beside what takes its lines into the event log: the choice of a speech-to-text provider,
 * the chips, the watch for questions, the session and the meeting calendar; it settles what a core that died in a meeting left.
 */
function prepareMeetings(
  { platform, db, sttProviders }: Pick<Parts, "platform" | "db" | "sttProviders">,
  meetingLog: MeetingLog,
  publish: RpcServer["publish"],
  models: ModelRunner,
  answers: Answers,
  budget: Budget
) {
  const { clock, logger, random, secrets, allowList, sockets } = platform
  const stt = chooseStt({ db, clock, logger, secrets, allowList, sockets, providers: sttProviders })
  const keyterms = createKeytermSource({ db, clock, logger, attendees: () => meetingCalendar.attendeeNames() })
  const suggestions = createCoreSuggestions({
    db,
    clock,
    logger,
    answers,
    budget,
    publish,
    saidTo: (meetingId) => sessionService.session.saidTo(meetingId)
  })
  const questions = createCoreQuestionWatch({ db, clock, random, logger, runner: models, listener: suggestions, budget })
  const sessionService = createSessionService({
    db,
    clock,
    random,
    logger,
    sttProvider: stt.provider,
    keyterms,
    meetingLog,
    questions,
    suggestions,
    calendar: { changed: () => meetingCalendar.changed() },
    publish
  })
  const meetingCalendar = createMeetingCalendar({ db, clock, logger, standing: sessionService.standing, publish })
  // A process that died between storing a line and appending its event left the log a line short of a meeting it keeps.
  for (const meeting of unfinishedMeetings(db)) if (meeting.keep) meetingLog.catchUp(meeting.id)
  sessionService.session.recover()
  return { meetingLog, stt, sessionService, suggestions, meetingCalendar }
}

/** Puts an open store on the socket, and returns the handle that takes it all down again. */
async function serve(parts: Parts): Promise<Core> {
  const { paths, lock, platform, db, startedAt, coreVersion, devMethods, workerScript, sttProviders, adapters, connectors, keepsBackups } =
    parts
  const { clock, logger, random, secrets } = platform
  const uptimeMs = (): number => Math.round(clock.monotonic() - startedAt)
  let follow: (stop: Promise<void>) => void = () => {}
  const stopped = new Promise<void>((resolve) => {
    follow = resolve
  })
  let stopping = false
  const stop = (): Promise<void> => {
    if (!stopping) {
      stopping = true
      follow(release())
    }
    return stopped
  }

  const state = { coreVersion, schemaVersion: schemaVersion(db), vectorSearch: db.vectorSearch }
  const seams = { db, clock, random, logger }
  const settings = (): ReturnType<typeof readSettings> => readSettings(db, logger)
  const providers = createProviderRegistry({
    adapters,
    catalog: CATALOG,
    secrets,
    settings,
    http: platform.http,
    // A part of the list of its own: a host it revokes with a key that is gone stays for a session whose speech-to-text is reached there.
    allowList: platform.allowList.part(),
    logger
  })
  const models = createModelRunner({ ...seams, secrets, settings, catalog: CATALOG, costOf, providers })
  const budget = createBudget({ db, clock, logger, secrets, catalog: CATALOG, costOf })
  // Asked at every reading, and not through `settings`, which logs every stored setting that no longer fits at each call.
  const extractionModel = (): string | null => servingExtractionModel(db, secrets, CATALOG)
  const verdictModel = (): string | null => servingRoleModel(db, secrets, CATALOG, VERDICT_ROLE)
  const embedding = createEmbeddingWork({ ...seams, models })
  const noteSeams = { db, clock, random, logger, models, readingModel: extractionModel }
  const readingScope = { loadedWorkspaces: parts.readLoadedWorkspaces }
  const retrieve = createRetriever({ db, clock, logger, models, backlogPending: embedding.backlogPending })
  const rank = createRanker({ db, clock, logger, models, backlogPending: embedding.backlogPending })
  const embedQueries = createQueryEmbedder({ db, clock, logger, models })
  const topicSearch = parts.topicsByMeaning ? { retrieve, embedQueries } : undefined
  const meetingLog = createMeetingLog({
    db,
    clock,
    random,
    logger,
    wake: () => scheduler.wake(),
    endAnswers: (meetingId) => answers.cancelAskedIn(meetingId)
  })
  const candidates: Candidates = new Map()
  // What an account's connector is built from, and how each credential offered in an account's place stands: the methods
  // and the check job share both, so that they reach a source the same way and each sees what the other made of an offer.
  const accounts = {
    connectors,
    secrets,
    files: (root: string) => platform.files(root),
    http: platform.http,
    sockets: platform.sockets,
    workers: platform.workers,
    clock,
    logger,
    settings,
    candidates
  }
  // A part of the list of their own: a host a source shares with a model provider, or with a session's speech-to-text,
  // stays when the source's last credential goes.
  const sourceHosts = createSourceHosts({ db, connectors, secrets, settings, allowList: platform.allowList.part() })
  const watches = createFolderWatches({ ...seams, folderWatch: platform.folderWatch, wake: () => scheduler.wake() })
  const stops = createAccountStops()
  // A check is called off only when its account is removed: it runs for a paused account, and an offer waits for it.
  const leaving = createAccountStops()
  // One for the calendar's reads and the removals alike: the token a removal forgets is the one the reads would use.
  const tokens = createAccessTokens({ http: platform.http, clock })
  const tellSourcesChanged = (accountId: string): void => rpc.publish("sources.changed", { accountIds: [accountId] })
  // Shared by every job that asks a source about one of an account's streams, by its cursor, by its listing or by id:
  // stopping the account's reads calls off each of them.
  const readSeams: SyncJobSeams = {
    ...accounts,
    db,
    random,
    stops,
    onAnswersErased: (answerIds) => tellAnswersChanged((event, params) => rpc.publish(event, params), answerIds),
    onFactsChanged: (subjectIds) => tellFactsChanged((event, params) => rpc.publish(event, params), subjectIds),
    onChanged: tellSourcesChanged
  }
  // Live alone: a paused meeting hears nothing, and one left paused must not hold a first read to five jobs a second.
  const inMeeting = (): boolean => meetings.sessionService.standing().state === "live"
  const scheduler = createScheduler({
    db,
    clock,
    logger,
    // Somebody waits for a check, and what a removal or an erasure takes away was asked to go, from the log file too: each is
    // short, and reads and cuts are many.
    first: [CHECK_JOB, DISCONNECT_JOB, TRUNCATE_LOG_JOB],
    inMeeting,
    // The embedding of chunks and notes, the reading of units for facts and of chunks for search are the jobs that call a model unasked:
    // each waits while the cap holds work on its role's model.
    held() {
      const capped = UNPROMPTED_JOBS.map(({ kind, role }) => ({ kind, ...budget.standing(role) })).filter(({ paused }) => paused !== null)
      // A live meeting's answers share the reading's provider and key: it waits for the meeting's end, whose new state wakes the queue.
      const kinds = new Set([...capped.map(({ kind }) => kind), ...(inMeeting() ? [NOTE_JOB] : [])])
      if (kinds.size === 0) return NOTHING_HELD
      const ends = capped.flatMap(({ nextLookAt }) => (nextLookAt === null ? [] : [nextLookAt]))
      return { kinds: [...kinds], until: ends.length === 0 ? null : Math.min(...ends) }
    },
    handlers: {
      // A unit that was cut again may hold chunks that wait for their vectors and to be read, and text to read for facts.
      ...followedBy(
        derivationHandlers({
          db,
          clock,
          models,
          onCut: (unit, kind) => extractionAfterCut({ db, clock, random }, unit, kind),
          readLoadedWorkspaces: parts.readLoadedWorkspaces
        }),
        () => {
          embedding.chunksMayWait()
          notesMayWait(noteSeams)
        }
      ),
      ...factDerivationHandlers({
        db,
        clock,
        logger,
        onFactsChanged: (subjectIds) => tellFactsChanged((event, params) => rpc.publish(event, params), subjectIds)
      }),
      ...disconnectHandlers({
        db,
        clock,
        random,
        onAnswersErased: (answerIds) => tellAnswersChanged((event, params) => rpc.publish(event, params), answerIds),
        onFactsChanged: (subjectIds) => tellFactsChanged((event, params) => rpc.publish(event, params), subjectIds)
      }),
      ...truncationHandlers({ db }),
      ...pruneHandlers(seams),
      ...onSchedule(
        { db, clock, random, leaving, hostsMayHaveChanged: () => sourceHosts.mayHaveChanged() },
        checkHandlers({ ...accounts, db, random, onChanged: tellSourcesChanged })
      ),
      ...syncHandlers(readSeams),
      ...refetchHandlers(readSeams),
      ...sweepHandlers(readSeams),
      ...calendarHandlers({
        ...seams,
        http: platform.http,
        secrets,
        tokens,
        stops,
        settings,
        version: coreVersion,
        onChanged: tellSourcesChanged,
        rowsChanged: () => meetings.meetingCalendar.changed()
      }),
      ...embedding.handlers,
      ...extractionHandlers({
        db,
        clock,
        logger,
        models,
        extractionModel,
        verdictModel,
        topicSearch,
        onFactsChanged: (subjectIds) => tellFactsChanged((event, params) => rpc.publish(event, params), subjectIds)
      }),
      ...meetingLog.handlers,
      // A chunk that was read may have notes that wait for their vectors, also after a run that failed.
      ...noteHandlers(noteSeams, embedding.chunksMayWait)
    }
  })
  /**
   * Queues every chunk owed a reading for search, tries again at once those that wait after a failure, and asks for the reading: at a
   * start, and after a key or a setting changes.
   */
  function queueChunksOwedNotes(): void {
    const queueAndAsk = async (): Promise<void> => {
      const target = { version: NOTE_VERSION, model: extractionModel() }
      const chunks = await queueAllChunksOwedNotes({ db, clock }, readingScope, target)
      if (chunks > 0) logger.info("ingest", "notes_owed", { chunks })
      if (retryFailedReadings(noteSeams)) scheduler.wake()
    }
    // Not awaited: a store of many chunks is queued a page at a time, and the socket is answered between two.
    void queueAndAsk().catch((err: unknown) => logger.error("jobs", "owed_failed", errorFields(err)))
  }
  const deepTakesTools = (): boolean => {
    const deep = servingModel("answer.deep", settings(), secrets, CATALOG)
    // No key serves deep answers: no deeper search can be asked of them, which the answer then says.
    return deep !== null && TAKES_TOOLS.has(deep.provider)
  }
  // An answer is told of on the socket, which is served only once everything here is built.
  const answers = createAnswers({
    ...seams,
    runner: models,
    retrieve: rank,
    bringUpToDate(subjectId) {
      const onFactsChanged = (subjectIds: string[]): void => tellFactsChanged((event, params) => rpc.publish(event, params), subjectIds)
      bringFactsUpToDate({ db, clock, logger, onFactsChanged }, subjectId)
    },
    saidTo: (meetingId) => meetings.sessionService.session.saidTo(meetingId),
    briefFor: (meetingId) => meetings.meetingCalendar.briefFor(meetingId),
    publish: (event, params) => rpc.publish(event, params),
    followUp: { embedQueries, deepTakesTools, budget }
  })
  // Before the socket listens: a start that cannot queue what it has to finish must not come to serve at all.
  resumeRemovals({ db, clock, random })
  // A source's secret that the core holds as it starts has that source's hosts allowed before any job asks for them.
  sourceHosts.mayHaveChanged()
  // Every stream that is read is read at a start, and each account's daily check is asked for where none waits.
  queueReads({ db, clock, random })
  for (const account of listAccounts(db)) queueDailyCheck({ db, clock, random }, account.id)
  // A restored backup holds again what a source deleted after it was taken, until a sweep of the stream finds it gone.
  if (parts.restored) sweepEveryStreamRead({ db, clock, random })
  // The calendar is read at a start too while a switch asks for it; with both off, whatever a core left of it goes.
  settleCalendar({ db, clock, random, settings })
  enqueueFactsOwed({ db, clock, random })
  queuePruneIfDue({ db, clock, random })
  settleWhatADeadCoreLeft(seams)
  const meetings = prepareMeetings(
    { platform, db, sttProviders },
    meetingLog,
    (event, params) => {
      rpc.publish(event, params)
      // A meeting that begins or ends holds the reading for search or lets it go.
      if (event === "session.state") scheduler.wake()
    },
    models,
    answers,
    budget
  )
  embedding.modelMayHaveChanged()
  const backups = createBackups({
    db,
    paths,
    clock,
    logger,
    timeMachine: platform.timeMachine,
    secondFolder: () => settings()["backups.secondFolder"],
    // A rewrite or a check holds the loop: no meeting in session and no answer being worked out may wait for it.
    idle: () => meetings.sessionService.standing().state === "idle" && !answers.answering()
  })
  const handlers = createHandlers({
    ...state,
    ...seams,
    ...meetings,
    pid: process.pid,
    loopDelay: platform.loopDelay,
    catalog: CATALOG,
    providers,
    allowList: platform.allowList,
    knownHosts: [...Object.values(CATALOG), ...Object.values(sttProviders), ...Object.values(connectors)].flatMap((entry) => entry.hosts),
    models,
    budget,
    retrieve,
    answers,
    extractionModel,
    verdictModel,
    topicSearch,
    replacedDecisionMarks: parts.replacedDecisionMarks,
    spokenInRecords: parts.spokenInRecords,
    readLoadedWorkspaces: parts.readLoadedWorkspaces,
    rank,
    deepSearch: { retrieve: rank, embedQueries, deepTakesTools },
    ...accounts,
    devMethods,
    startedAt,
    backups,
    wake() {
      embedding.chunksMayWait()
      notesMayWait(noteSeams)
      scheduler.wake()
    },
    stopReads: (accountId) => stops.stop(accountId),
    stopChecks: (accountId) => leaving.stop(accountId),
    credentialsMayHaveChanged: () => sourceHosts.mayHaveChanged(),
    releaseGrant(account) {
      releaseGoogleGrant({ http: platform.http, clock, logger, secrets, tokens, settings }, account)
      // The removal took the account's calendar rows: windows stop showing its meetings now, not at the next edge of a cue.
      meetings.meetingCalendar.changed()
    },
    foldersMayHaveChanged: () => void watches.mayHaveChanged(),
    secretSet(accountId) {
      sourceHosts.mayHaveChanged()
      queueReads({ db, clock, random }, accountId)
      queueDailyCheck({ db, clock, random }, accountId)
      requestCalendarRead({ db, clock, random, settings }, accountId)
    },
    resumed() {
      // A source that was away before the sleep is tried as after its first failure: the network the Mac wakes to is another.
      restartUnavailableWaits(db, isoTime(clock.now()))
      queueReads({ db, clock, random })
      requestCalendarRead({ db, clock, random, settings })
      // A reading that failed before the sleep is tried again now, as a source is, and a run given up on is asked for anew.
      retryFailedReadings(noteSeams)
      // The core's timers do not count the Mac's sleep: a cue that came or went meanwhile is told now.
      meetings.meetingCalendar.changed()
      scheduler.wake()
      // A folder whose watch was refused or ended is watched again: the Mac may wake to a disk that was away.
      void watches.mayHaveChanged()
    },
    configurationMayHaveChanged() {
      // Where a source is reached is a setting too.
      sourceHosts.mayHaveChanged()
      providers.mayHaveChanged()
      embedding.modelMayHaveChanged()
      settleCalendar({ db, clock, random, settings })
      meetings.meetingCalendar.changed()
      queueChunksOwedNotes()
      scheduler.wake()
    },
    // The shutdown method has nobody to tell of a failed stop: whoever waits on `stopped` hears of it.
    stop: () => void stop().catch(() => {})
  })
  const { session } = meetings.sessionService
  const rpc = createRpcServer({ handlers, devMethods, logger, clock, random, onAudio: (id, frame) => session.audio(id, frame) })
  const server = await listenUnixSocket(paths.socket, (connection) => rpc.accept(connection), clock)

  async function closeSocket(): Promise<void> {
    const closed = server.close()
    rpc.closeAll()
    await closed
  }

  // Ends the daily looks for history that has come due to be pruned, which begin once the queue has started.
  let endPruneLooks: Cancel = () => {}

  async function release(): Promise<void> {
    rpc.publish("core.status", { status: "stopping" })
    // While the connections are still there to hear of it, and the store is still open to take what the session holds.
    meetings.sessionService.interrupt()
    // What the chips and the cue still wait for, such as the end of a pause, would read the store once it is closed.
    meetings.suggestions.stop()
    meetings.meetingCalendar.stop()
    // While the socket still carries their end to whoever follows them, and well before the store closes.
    answers.cancelAll()
    // A watch keeps the process alive, and a change it told later would queue a read in a store that is closing.
    watches.close()
    await closeSocket()
    try {
      // No look may queue a job once the queue has stopped, and the timer that waits for the next would hold the process a day.
      endPruneLooks()
      // The store stays open until the background work has let go of it.
      await scheduler.stop()
      await backups.stop()
      db.close()
      logger.info(SCOPE, "stopped", { uptimeMs: uptimeMs() })
    } finally {
      try {
        await platform.close()
      } finally {
        lock.release()
      }
    }
  }

  try {
    logger.info(SCOPE, "ready", { ...state, workerScript, secrets: secrets.names().length, startMs: uptimeMs() })
    // Within the guard: the backups write their record as they begin, and a start that cannot write it must not go on serving.
    if (keepsBackups) backups.start()
  } catch (err) {
    // A start that fails this late must not leave the socket serving a core that reported it could not start.
    await closeSocket()
    throw err
  }
  // The cue keeps its own time from what the calendar holds at the start, once the socket is there to tell windows on.
  meetings.meetingCalendar.changed()
  // Begun last, so that a start that fails has no background work to stop before its store is closed.
  scheduler.start()
  // Not awaited, and only once the socket listens: a folder on a disk that does not answer never keeps a core from serving.
  void watches.mayHaveChanged()
  queueChunksOwedNotes()
  endPruneLooks = startPruneLooks({ ...seams, wake: () => scheduler.wake() })
  return { paths, socketPath: paths.socket, stop, stopped }
}

/**
 * Puts right what only a start can tell was left half done: an answer still marked as running has nobody working it out, a chunk that
 * went in a migration or without the vector extension left its vector behind, and one that took another time without it the old time.
 */
function settleWhatADeadCoreLeft({ db, clock, random, logger }: Pick<Platform, "clock" | "random" | "logger"> & { db: Db }): void {
  const answers = failRunningAnswers(db, INTERRUPTED)
  if (answers > 0) logger.info("answer", "interrupted", { answers })
  // An answer prepared before anyone asked and never shown has nobody left to show it to: it goes, as at its meeting's end.
  const unshown = db.transaction(() => {
    const erased = eraseUnshownAnswers(db).length
    if (erased > 0) truncateLogSoon({ db, clock, random })
    return erased
  })
  if (unshown > 0) logger.info("answer", "unshown_erased", { answers: unshown })
  const vectors = db.transaction(() => {
    const removed = removeOrphanVectors(db)
    // A vector is made of what its chunk said, and the chunk may have gone with a deletion: the log file is emptied as after any erasure.
    if (removed > 0) truncateLogSoon({ db, clock, random })
    return removed
  })
  if (vectors > 0) logger.info("store", "orphan_vectors_removed", { vectors })
  const times = correctVectorTimes(db)
  if (times > 0) logger.info("store", "vector_times_corrected", { vectors: times })
}

/** Makes the sweep of every stream that is read due now: a sweep under way goes on, and its run decides for any other. */
function sweepEveryStreamRead(seams: Pick<Platform, "clock" | "random"> & { db: Db }): void {
  const { db } = seams
  db.transaction(() => {
    for (const account of listAccounts(db)) {
      const state = readAccountState(db, account.id)
      if (!isRead(account, state)) continue
      sweepNow(seams, account.id, state.streams)
    }
  })
}
