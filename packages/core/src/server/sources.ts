import { DEVELOPMENT_SOURCE_NAMES, isSourceName, RpcError, sourceSecretName, type MethodResult } from "@kuroko/protocol"
import { GOOGLE_SOURCE } from "../connectors/google/index"
import { LOCALFS_SOURCE, readsAnotherWay } from "../connectors/localfs/index"
import { accountConfigSchema } from "../connectors/registry"
import {
  candidateSecretName,
  connectorOf,
  queueStreams,
  slotsOf,
  STREAM_JOBS,
  SYNC_JOB,
  syncRequest,
  type Candidates,
  type ConnectorSeams
} from "../ingest/accounts"
import { CALENDAR_JOB, eraseCalendar } from "../ingest/calendar"
import { CHECK_JOB, checkRequest, ownAccount, takeCandidate } from "../ingest/check"
import { disconnectAccount } from "../ingest/disconnect"
import { isoTime } from "../ingest/encoding"
import { DERIVE_JOB } from "../ingest/derive"
import { readingOfAll, type FirstReads, type Preparations, type ReadUnderWay } from "../ingest/firstReads"
import { enqueue } from "../ingest/jobs"
import { MOST_READING_TRIES } from "../ingest/notes"
import { queueRefetches } from "../ingest/refetch"
import { dropWaitingCheck, queueDailyCheck } from "../ingest/schedule"
import { queueSweeps, SWEEP_EVERY_MS, sweepNow } from "../ingest/sweep"
import { isRead } from "../ingest/syncJob"
import { newId, type Random } from "../platform/random"
import {
  countAccountRows,
  insertManagedAccount,
  listAccounts,
  listStreams,
  readAccountState,
  restartStream,
  saveAccountConfig,
  setAccountPaused,
  type AccountInUse,
  type AccountState,
  type SourceAccount,
  type StreamRef
} from "../store/accounts"
import type { CodeStore } from "../store/code"
import type { Db } from "../store/database"
import { deleteAccountJobs, openJob, openStreamRunTimes } from "../store/jobs"
import { countSearchWaits, type SearchWaits } from "../store/searchWaits"
import { limitedUntil, setAsideCounts } from "../store/streamRuns"
import { confirmSweep, sweepsShown } from "../store/sweeps"
import type { CallContext, ServiceHandlers } from "./rpc"

export interface SourcesDependencies extends ConnectorSeams {
  db: Db
  random: Random
  /** Whether the core serves the development methods: only then does a source that exists for development connect. */
  devMethods: boolean
  /** The credentials offered in place of accounts' own, which the check job shares. */
  candidates: Candidates
  /** Tells the background work that jobs may have been queued. */
  wake(): void
  /** Calls off whatever reads the account now. */
  stopReads(accountId: string): void
  /** What the core knows of how far the first reads of the accounts' streams have got. */
  firstReads: Pick<FirstReads, "of">
  /** What the core knows of the work that makes what those reads brought searchable. */
  preparations: Pick<Preparations, "look">
  /** What makes what a source brought searchable now, and why any of it waits. */
  searchWork(): SearchWork
  /** Calls off the check of the account that is under way: for an account on its way out alone. */
  stopChecks(accountId: string): void
  /** Told that a secret of the account was set: what waited for it is asked for. */
  secretSet(accountId: string): void
  /** Told that an account's secrets were offered or forgotten: the hosts its source is reached at may be others now. */
  credentialsMayHaveChanged(): void
  /**
   * Gives up at its source what the account's credential was granted, and forgets what the core keeps of it beside its secrets. Told once
   * the account's removal is stored and while its secrets are still held; it hands any request to the HTTP seam before it returns.
   */
  releaseGrant(account: SourceAccount): void
  /** Told that an account was set up, paused, resumed or removed: the folders the core watches may be others now. */
  foldersMayHaveChanged(): void
  /** The copies of the repositories' code. */
  code: Pick<CodeStore, "standings">
  /** Asks for the newest code of the account's repositories now. */
  readCode(accountId: string): void
}

/** Why work that makes what a source brought searchable waits: the cap, a model with no price, or a live meeting. */
export type SearchHold = "over_cap" | "unpriced_model" | "meeting"

/** What makes what a source brought searchable now, and why any of it waits. */
export interface SearchWork {
  /** The name of the index the vectors are made in now; null while none is. */
  index: string | null
  /** Whether a model reads chunks for search. */
  reads: boolean
  /** Why the embedding of chunks and notes waits now; null while it goes on. */
  embedHeld: SearchHold | null
  /** Why the reading of chunks for search waits now; null while it goes on. */
  readHeld: SearchHold | null
}

type SourcesHandlers = Pick<
  ServiceHandlers,
  | "sources.list"
  | "sources.connect"
  | "sources.setSecret"
  | "sources.check"
  | "sources.configure"
  | "sources.pause"
  | "sources.resume"
  | "sources.syncNow"
  | "sources.sweepNow"
  | "sources.confirmSweep"
  | "sources.remove"
  | "sources.replaceCredential"
>
type Listed = MethodResult<"sources.list">["accounts"][number]

// What is said of the reads of a stream that no job reads: one of an account the core does not run.
const NOT_RUN = { lagMs: null, nextRunAt: null, limitedUntil: null, setAside: null, sweepHeld: null, sweepFailed: null, reading: null }
const NOT_READ = { lastOkAt: null, lastError: null }
// How an account the core does not run is listed, whatever it stores: its configuration has another shape, and nothing checks it.
const UNMANAGED = {
  managed: false,
  reading: null,
  preparing: null,
  configured: false,
  containers: [],
  since: null,
  identity: null,
  checking: false,
  check: null,
  secrets: [],
  candidate: null,
  code: []
}
const ANOTHER_HELD =
  "the account holds another secret there and a check has named who it acts as: offer the new one with sources.replaceCredential"
const NOT_SET_UP = "the account is not set up to read anything yet: choose what it reads first"
const PAUSED = "the account is paused: resume it first"
const CALENDAR_ONLY =
  "a Google account reads its calendar while the brief or the cue is on: it has nothing to choose, pause, read again or replace"
const READ_ANOTHER_WAY =
  "the account reads its folder the other way, whole or in parts, and each way holds every file under ids of its own: remove the account and add the folder again"

/** The methods that report on the connected sources, and that connect, set up, pause and remove the accounts the core runs. */
export function sourcesHandlers(dependencies: SourcesDependencies): SourcesHandlers {
  const { db, clock, random, logger, secrets, devMethods, candidates, wake, stopReads, stopChecks, secretSet, firstReads } = dependencies
  const { credentialsMayHaveChanged, foldersMayHaveChanged, preparations, searchWork } = dependencies
  const seams = { db, clock, random }
  const changed = ({ publish }: CallContext, accountId: string): void => publish("sources.changed", { accountIds: [accountId] })

  /** An account the core runs with how it stands, or throws RpcError `not_found`: for one that is another's, gone or on its way out. */
  function own(accountId: string): { account: SourceAccount; state: AccountState } {
    const found = ownAccount(db, accountId)
    // The id is the client's text, so the message does not repeat it.
    if (found === undefined) throw new RpcError("not_found", "no account of that id is the core's to change")
    return found
  }

  /** An account the core runs whose reads and credential a client may steer, or throws: `conflict` for a Google account. */
  function ownSteered(accountId: string): { account: SourceAccount; state: AccountState } {
    const found = own(accountId)
    // A refused grant is mended by connecting again, and the brief and the cue are what ask for the calendar.
    if (found.account.source === GOOGLE_SOURCE) throw new RpcError("conflict", CALENDAR_ONLY)
    return found
  }

  /** Whether a check of an account is under way or due: one that waits for a later time, as a daily one does, is neither. */
  function isBeingChecked(accountId: string): boolean {
    const job = openJob(db, CHECK_JOB, accountId)
    return job !== undefined && (job.status === "running" || job.runAt <= isoTime(clock.now()))
  }

  /** A stream's first read where one is under way, as far as the core knows; null for a stream read through, or that halted. */
  function underWay(ref: StreamRef, lastOkAt: string | null): ReadUnderWay | null {
    const known = firstReads.of(ref)
    // A run that stopped for a check or the user to mend is not read on: its row says why instead.
    if (known?.halted === true) return null
    if (known !== undefined) return known
    // Nothing was heard of it since the core started, or its source cannot tell how far it got: until it was read through, it is read.
    return lastOkAt === null ? { progress: undefined, leftMs: null } : null
  }

  /**
   * How the work that makes what an account's first reads brought searchable stands, once they are over and while any of it
   * waits: with why it waits now, where it does, and then no time left.
   */
  function preparing(accountId: string, reading: boolean, work: SearchWork): Listed["preparing"] {
    const waits = countSearchWaits(db, accountId, {
      cutKind: DERIVE_JOB,
      index: work.index,
      reads: work.reads,
      mostReadingTries: MOST_READING_TRIES
    })
    const preparation = preparations.look(accountId, reading, waits.cuts + waits.chunks)
    if (preparation === null) return null
    const held = heldBy(waits, work)
    return { fraction: preparation.fraction, leftMs: held === null ? preparation.leftMs : null, held }
  }

  function listed({ id, source, label, status, config }: AccountInUse, work: SearchWork): Listed {
    const state = readAccountState(db, id)
    const named = { accountId: id, source, label, status }
    const counts = countAccountRows(db, id)
    const rows = listStreams(db, id).map(({ stream, lastOkAt, lastError }) => ({ stream, lastOkAt, lastError, ...NOT_RUN }))
    if (state?.managed !== true) return { ...named, ...UNMANAGED, streams: rows, ...counts }
    const { containers, since } = accountConfigSchema.parse(config)
    const read = new Map(rows.map((row) => [row.stream, row]))
    const now = clock.now()
    // Four lookups an account, whatever the number of its streams.
    const limited = limitedUntil(db, id, isoTime(now))
    const nextRuns = openStreamRunTimes(db, SYNC_JOB, id)
    const setAside = setAsideCounts(db, id)
    const sweeps = sweepsShown(db, id)
    // A paused account is read no further, and one with nothing chosen reads nothing.
    const reads = isRead({ status }, state)
    const underWays = new Map(
      reads ? state.streams.map((stream) => [stream, underWay({ accountId: id, stream }, read.get(stream)?.lastOkAt ?? null)]) : []
    )
    const reading = (stream: string): ReadUnderWay[] => {
      const found = underWays.get(stream)
      return found === undefined || found === null ? [] : [found]
    }
    const accountReading = readingOfAll(state.streams.flatMap(reading))
    return {
      ...named,
      managed: true,
      configured: state.configured,
      containers,
      since,
      identity: state.identity,
      checking: isBeingChecked(id),
      check: state.check,
      secrets: slotsOf(source).map((slot) => ({ slot, held: secrets.has(sourceSecretName(id, slot)) })),
      candidate: candidates.get(id) ?? null,
      // The streams it is set to read, read yet or not: one it reads no more keeps its row, which is not shown.
      streams: state.streams.map((stream) => {
        const { lastOkAt, lastError } = read.get(stream) ?? NOT_READ
        return {
          stream,
          lastOkAt,
          lastError,
          // Since a read last reached its window's end, so short by the length of that run. A clock that was set back makes it
          // nothing, never less: the protocol takes no lag below 0.
          lagMs: lastOkAt === null ? null : Math.max(0, now - Date.parse(lastOkAt)),
          nextRunAt: nextRuns.get(syncRequest(id, stream).key) ?? null,
          limitedUntil: limited,
          setAside: setAside.get(stream) ?? 0,
          sweepHeld: sweeps.get(stream)?.held ?? null,
          sweepFailed: sweeps.get(stream)?.failed ?? null,
          reading: readingOfAll(reading(stream))
        }
      }),
      reading: accountReading,
      preparing: preparing(id, accountReading !== null, work),
      code: dependencies.code
        .standings(id)
        .map(({ accountId: _account, repositoryId, ...standing }) => ({ container: repositoryId, ...standing })),
      ...counts
    }
  }

  return {
    "sources.list"() {
      const work = searchWork()
      return { accounts: listAccounts(db).map((account) => listed(account, work)) }
    },
    "sources.connect"({ source, label = source, options = {} }, context) {
      if (DEVELOPMENT_SOURCE_NAMES.includes(source) && !devMethods) {
        throw new RpcError("not_found", "that source connects only on a core that serves the development methods")
      }
      const account: SourceAccount = {
        id: newId(clock, random),
        source,
        label,
        config: { containers: [], since: null, options },
        status: "connected",
        createdAt: isoTime(clock.now())
      }
      // Refused here and not at the first check: an account whose connector cannot be built could never be asked about.
      connectorOf(dependencies, account)
      insertManagedAccount(db, account)
      logger.info("sources", "connected", { accountId: account.id, source })
      changed(context, account.id)
      return { accountId: account.id }
    },
    "sources.setSecret"({ accountId, slot, value }, context) {
      const { account, state } = own(accountId)
      if (!slotsOf(account.source).includes(slot)) {
        throw new RpcError("invalid_params", "sources.setSecret params are invalid: slot: the account's source keeps no secret there")
      }
      const name = sourceSecretName(accountId, slot)
      const held = secrets.get(name)
      // The shell hands every secret over again each time it reaches the core: the one that is held changes nothing.
      if (held === value) return {}
      // Once a check has named who the account acts as, another credential is taken only through a check of its own.
      if (held !== undefined && state.identity !== null) throw new RpcError("conflict", ANOTHER_HELD)
      secrets.set(name, value)
      logger.info("sources", "secret_set", { accountId, slot })
      secretSet(accountId)
      wake()
      // A slot that was held is listed as it was, so there is nothing to tell of it.
      if (held === undefined) changed(context, accountId)
      return {}
    },
    "sources.check"({ accountId }, context) {
      own(accountId)
      enqueue(seams, checkRequest(accountId))
      wake()
      changed(context, accountId)
      return {}
    },
    async "sources.configure"({ accountId, containers, since }, context) {
      const { account, state } = ownSteered(accountId)
      const answer = state.check?.answer ?? null
      if (answer?.problem !== null) throw new RpcError("conflict", "the account's credential has not passed a check: check it first")
      const offered = new Set(answer.containers.map((container) => container.id))
      const stray = containers.findIndex((id) => !offered.has(id))
      // The id is the client's text, so the message names it by its place in the list.
      if (stray !== -1) {
        throw new RpcError("invalid_params", `sources.configure params are invalid: containers.${stray}: not offered by the last check`)
      }
      const { options } = accountConfigSchema.parse(account.config)
      const config = { containers: [...new Set(containers)], since, options }
      const streams = await connectorOf(dependencies, { ...account, config }).streams()
      db.transaction(() => {
        // The streams were asked for meanwhile: the account is read again, since it may have been removed, paused or set up anew.
        const now = own(accountId)
        const before = accountConfigSchema.parse(now.account.config)
        if (now.account.source === LOCALFS_SOURCE) {
          // A stream left out keeps what it read, so the other way's copy of each file would stay, out of reach of its deletion.
          const read = [...now.state.streams, ...listStreams(db, accountId).map(({ stream }) => stream)]
          if (readsAnotherWay(read, streams)) throw new RpcError("conflict", READ_ANOTHER_WAY)
        }
        // A source that reads no further back than the old time let it would read nothing more, and its cursors may hold what
        // its deletions are found by: they stay.
        const historyMs = isSourceName(account.source) ? dependencies.connectors[account.source].historyMs : undefined
        const earlier =
          now.state.configured &&
          before.since !== null &&
          (since === null || since < before.since) &&
          (historyMs === undefined || Date.parse(before.since) > clock.now() - historyMs)
        saveAccountConfig(db, accountId, config, streams)
        deleteAccountJobs(
          db,
          STREAM_JOBS,
          accountId,
          streams.map((stream) => syncRequest(accountId, stream).key)
        )
        // Every stream that was read before, chosen now or not: one that is chosen again later must not go on from where it was.
        if (earlier) for (const { stream } of listStreams(db, accountId)) restartStream(db, { accountId, stream }, isoTime(clock.now()))
        if (now.account.status !== "paused") {
          queueStreams(seams, accountId, streams)
          queueSweeps(seams, accountId, streams)
          queueRefetches(seams, accountId, streams)
        }
      })
      // Once the choice is stored: a read that is under way read by what was chosen before, and its stream is read anew if still chosen.
      stopReads(accountId)
      foldersMayHaveChanged()
      wake()
      changed(context, accountId)
      return {}
    },
    "sources.pause"({ accountId }, context) {
      const { account, state } = ownSteered(accountId)
      if (!state.configured) throw new RpcError("conflict", NOT_SET_UP)
      if (account.status === "paused") return {}
      db.transaction(() => {
        setAccountPaused(db, accountId, true)
        // A read that waited would be taken once its time came: an account that rests has none queued.
        deleteAccountJobs(db, STREAM_JOBS, accountId)
        dropWaitingCheck(seams, accountId)
      })
      stopReads(accountId)
      foldersMayHaveChanged()
      changed(context, accountId)
      return {}
    },
    "sources.resume"({ accountId }, context) {
      const { account, state } = ownSteered(accountId)
      if (!state.configured) throw new RpcError("conflict", NOT_SET_UP)
      if (account.status !== "paused") return {}
      db.transaction(() => {
        setAccountPaused(db, accountId, false)
        queueStreams(seams, accountId, state.streams)
        queueSweeps(seams, accountId, state.streams)
        queueRefetches(seams, accountId, state.streams)
        queueDailyCheck(seams, accountId)
      })
      foldersMayHaveChanged()
      wake()
      changed(context, accountId)
      return {}
    },
    "sources.syncNow"({ accountId }) {
      const { account, state } = ownSteered(accountId)
      if (!state.configured) throw new RpcError("conflict", NOT_SET_UP)
      if (account.status === "paused") throw new RpcError("conflict", PAUSED)
      // Nothing the listing says of the account changes by this, so nobody is told.
      db.transaction(() => queueStreams(seams, accountId, state.streams))
      dependencies.readCode(accountId)
      wake()
      return {}
    },
    "sources.sweepNow"({ accountId }) {
      const { account, state } = ownSteered(accountId)
      if (!state.configured) throw new RpcError("conflict", NOT_SET_UP)
      if (account.status === "paused") throw new RpcError("conflict", PAUSED)
      // Nothing the listing says of the account changes by this, so nobody is told.
      db.transaction(() => sweepNow(seams, accountId, state.streams))
      wake()
      return {}
    },
    "sources.confirmSweep"({ accountId, stream, at }, context) {
      const { account, state } = ownSteered(accountId)
      if (!state.configured) throw new RpcError("conflict", NOT_SET_UP)
      if (account.status === "paused") throw new RpcError("conflict", PAUSED)
      const now = clock.now()
      db.transaction(() => {
        // The time names the sweep the list showed, so that a later one that took its place is not let go on by it.
        const confirmed = { heldAt: at, dueAt: isoTime(now + SWEEP_EVERY_MS), at: isoTime(now) }
        if (!state.streams.includes(stream) || !confirmSweep(db, { accountId, stream }, confirmed)) {
          throw new RpcError("conflict", "no sweep of that stream and time waits to be confirmed: list the sources again")
        }
        queueRefetches(seams, accountId, state.streams)
      })
      wake()
      changed(context, accountId)
      return {}
    },
    "sources.remove"({ accountId }, context) {
      const { account } = own(accountId)
      db.transaction(() => {
        disconnectAccount(seams, accountId)
        deleteAccountJobs(db, [CHECK_JOB, CALENDAR_JOB, ...STREAM_JOBS], accountId)
        // With the call, not with the removal's steps: nothing Google gave is kept once its account is disconnected.
        eraseCalendar(seams, accountId)
      })
      stopReads(accountId)
      stopChecks(accountId)
      // While the account's secrets are still held: a revocation is asked with them, and their source's hosts leave the list with them.
      dependencies.releaseGrant(account)
      foldersMayHaveChanged()
      // Only once the removal is stored: one that could not be stored leaves an account that still needs its secrets, an offered one too.
      for (const slot of slotsOf(account.source)) secrets.set(sourceSecretName(accountId, slot), null)
      takeCandidate(secrets, accountId)
      candidates.delete(accountId)
      credentialsMayHaveChanged()
      logger.info("sources", "removed", { accountId })
      wake()
      changed(context, accountId)
      return {}
    },
    "sources.replaceCredential"({ accountId, secrets: offered }, context) {
      const { account, state } = ownSteered(accountId)
      if (state.identity === null) {
        throw new RpcError("conflict", "no check has named who the account's credential acts as, so another cannot be held against it")
      }
      if (candidates.get(accountId)?.state === "checking") {
        throw new RpcError("conflict", "a credential offered for the account is still being checked")
      }
      const slots = slotsOf(account.source)
      if (Object.keys(offered).some((named) => !slots.some((slot) => slot === named))) {
        throw new RpcError(
          "invalid_params",
          "sources.replaceCredential params are invalid: secrets: the account's source keeps no secret there"
        )
      }
      // Queued first: an offer that is marked as being checked with no check to settle it would refuse every later one.
      enqueue(seams, checkRequest(accountId))
      for (const slot of slots) {
        const value = offered[slot]
        if (value !== undefined) secrets.set(candidateSecretName(accountId, slot), value)
      }
      const offerId = newId(clock, random)
      candidates.set(accountId, { offerId, state: "checking", problem: null })
      // Before the check is taken: it reaches the source with the offer, also for an account whose own secret is not held.
      credentialsMayHaveChanged()
      // The offer's check is a job, and one job runs at a time: a read that is under way would keep it waiting.
      stopReads(accountId)
      wake()
      changed(context, accountId)
      return { offerId }
    }
  }
}

/** Why what waits of an account waits now: the embedding's hold where a vector waits, else the reading's where a chunk waits to be read. */
function heldBy({ vectors, readings }: SearchWaits, { embedHeld, readHeld }: SearchWork): SearchHold | null {
  return (vectors > 0 ? embedHeld : null) ?? (readings > 0 ? readHeld : null)
}
