import { type MethodResult, PROTOCOL_VERSION, RpcError, type Settings } from "@kuroko/protocol"
import type { AnswerEngine } from "../answer/engine"
import type { ConnectorRegistry } from "../connectors/registry"
import type { Retrieve } from "../index/types"
import type { Candidates } from "../ingest/accounts"
import type { FirstReads, Preparations } from "../ingest/firstReads"
import { NOTE_VERSION } from "../ingest/notes"
import type { Suggestions } from "../live/questions/suggestions"
import type { Budget } from "../models/budget"
import { type ModelCatalog, resolveRole } from "../models/config"
import type { ProviderRegistry } from "../models/registry"
import type { AllowList, Http } from "../platform/http"
import type { LoopDelay } from "../platform/loopDelay"
import type { Secrets } from "../platform/secrets"
import type { WebSockets } from "../platform/websockets"
import type { Workers } from "../platform/workers"
import type { SourceAccount } from "../store/accounts"
import type { CodeStore } from "../store/code"
import { countJobs } from "../store/jobs"
import { readSettings } from "../store/settings"
import { countReadings } from "../store/notes"
import { countNoteVectors, countVectors, findVectorIndex } from "../store/vectors"
import { answerHandlers } from "./answers"
import { auditHandlers } from "./audit"
import type { Backups } from "./backups"
import { type DevDependencies, devHandlers } from "./dev"
import { diagnosticsHandlers } from "./diagnostics"
import { doctorHandlers } from "./doctor"
import { factsHandlers } from "./facts"
import { indexHandlers } from "./index"
import { type MeetingCalendar, meetingCalendarHandlers } from "./meetingCalendar"
import type { MeetingLog } from "./meetingLog"
import { meetingsHandlers } from "./meetings"
import { modelsHandlers } from "./models"
import { peopleHandlers } from "./people"
import type { ServiceHandlers } from "./rpc"
import { searchHandlers } from "./search"
import { secretsHandlers } from "./secrets"
import { sessionHandlers, type SessionService } from "./session"
import { settingsHandlers } from "./settings"
import { sourcesHandlers, type SearchWork } from "./sources"
import type { SttChoice } from "./stt"
import { suggestionHandlers } from "./suggestions"
import { usageHandlers } from "./usage"

export interface HandlerDependencies extends DevDependencies {
  coreVersion: string
  /** The id of the process the core runs in. */
  pid: number
  schemaVersion: number
  vectorSearch: boolean
  loopDelay: LoopDelay
  secrets: Secrets
  /** What builds each source's connector. */
  connectors: ConnectorRegistry
  /** With `sockets`, what an account's connector reaches its source through. */
  http: Http
  sockets: WebSockets
  /** Where an account's connector runs a task in a thread of its own: a folder's PDFs are read in one. */
  workers: Workers
  /** The hosts the core may reach, which the report lists. */
  allowList: Pick<AllowList, "hosts">
  /** The hosts Kuroko's own tables name: the report names only these. */
  knownHosts: readonly string[]
  /** The settings as they stand, for whatever builds a source's connector. */
  settings(): Pick<Settings, "sources.endpoints">
  /** Whether the core serves the development methods. */
  devMethods: boolean
  /** The credentials offered in place of accounts' own, which the check job shares. */
  candidates: Candidates
  stt: SttChoice
  sessionService: SessionService
  meetingLog: MeetingLog
  /** The models each provider has: with the keys and the settings, it says whether a model answers. */
  catalog: ModelCatalog
  /** The model that serves the `extract` role now, or null while none does. */
  extractionModel(): string | null
  /** Where the cap on what Kuroko spends by itself stands. */
  budget: Budget
  /** What builds each provider's client with its key and allows its hosts. */
  providers: Pick<ProviderRegistry, "get">
  retrieve: Retrieve
  answers: AnswerEngine
  suggestions: Suggestions
  /** What a window is shown of the user's calendar. */
  meetingCalendar: MeetingCalendar
  /** `clock.monotonic()` at the moment the core started. */
  startedAt: number
  /** How the backups of the data folder stand, whether or not this core keeps them. */
  backups: Pick<Backups, "standing">
  /** Told once a key or a setting has changed, either of which can change the models the core uses. */
  configurationMayHaveChanged(): void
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
  code: Pick<CodeStore, "open" | "standings">
  /** Asks for the newest code of the account's repositories now. */
  readCode(accountId: string): void
  /** Told that the Mac woke from sleep: what is read in the background is read again at once. */
  resumed(): void
  /** Begins stopping the core; called once the shutdown call has been answered. */
  stop(): void
}

const CAPABILITIES: readonly string[] = []

/** A handler for every method a caller supplies: those that report on the core, stop it or tell it of a wake, and each family's own. */
export function createHandlers(dependencies: HandlerDependencies): ServiceHandlers {
  const { coreVersion, pid, schemaVersion, vectorSearch, db, clock, logger, loopDelay, secrets, catalog, models, startedAt, stop } =
    dependencies
  const { stt, sessionService, meetingLog, backups, meetingCalendar } = dependencies

  /** Whether a model answers: the settings name one whose key is set, or a key is set for a provider that has one. */
  function answerModelIsSetUp(): boolean {
    try {
      resolveRole("answer.fast", readSettings(db, logger), secrets, catalog)
      return true
    } catch (err) {
      if (err instanceof RpcError && err.code === "not_configured") return false
      throw err
    }
  }

  /** The vectors of the embedding model in use; none at all while no model is in use, or nothing was ever embedded with it. */
  function vectorCounts(): MethodResult<"health">["vectors"] {
    const embedding = models.embedding()
    const index = embedding === null ? undefined : findVectorIndex(db, embedding)
    return index === undefined ? { embedded: 0, waiting: 0 } : countVectors(db, index)
  }

  /** The chunks read for search and those that wait to be, and the notes that wait for a vector of the embedding model in use. */
  function readingCounts(): MethodResult<"health">["notes"] {
    const embedding = models.embedding()
    const index = embedding === null ? undefined : findVectorIndex(db, embedding)
    const read = countReadings(db, { version: NOTE_VERSION, model: dependencies.extractionModel() })
    return { ...read, unembedded: index === undefined ? 0 : countNoteVectors(db, index).waiting }
  }

  return {
    hello({ protocolVersion }) {
      if (protocolVersion !== PROTOCOL_VERSION) {
        throw new RpcError("version_mismatch", `the client speaks protocol version ${protocolVersion}, the core ${PROTOCOL_VERSION}`, {
          details: { coreProtocolVersion: PROTOCOL_VERSION, clientProtocolVersion: protocolVersion }
        })
      }
      return { protocolVersion: PROTOCOL_VERSION, coreVersion, capabilities: [...CAPABILITIES], pid }
    },
    health() {
      const backupStanding = backups.standing()
      return {
        // Without vector search the core still answers, from keyword search alone, and a backup that failed left the older ones.
        status: vectorSearch && !backupStanding.failed ? "ok" : "degraded",
        coreVersion,
        uptimeMs: Math.round(clock.monotonic() - startedAt),
        schemaVersion,
        vectorSearch,
        eventLoopDelayMs: { p50: loopDelay.p50(), p99: loopDelay.p99() },
        jobs: countJobs(db),
        sttProvider: stt.configured(),
        session: sessionService.standing().state,
        models: { answer: answerModelIsSetUp(), embedding: models.embedding() !== null },
        vectors: vectorCounts(),
        notes: readingCounts(),
        backups: backupStanding
      }
    },
    shutdown(_params, { afterResponse }) {
      afterResponse(stop)
      return {}
    },
    "system.resumed"() {
      dependencies.resumed()
      return {}
    },
    ...doctorHandlers(dependencies),
    ...diagnosticsHandlers(dependencies),
    ...secretsHandlers({ ...dependencies, keyChanged: (name) => sessionService.keyChanged(name) }),
    ...settingsHandlers(dependencies),
    ...modelsHandlers(dependencies),
    ...searchHandlers(dependencies),
    ...sourcesHandlers(dependencies),
    ...factsHandlers(dependencies),
    ...peopleHandlers(dependencies),
    ...answerHandlers(dependencies),
    ...usageHandlers(dependencies),
    ...indexHandlers(dependencies),
    ...sessionHandlers(sessionService, meetingCalendar),
    ...meetingsHandlers({ db, meetingLog, logger, standing: sessionService.standing }),
    ...suggestionHandlers(dependencies),
    ...meetingCalendarHandlers(meetingCalendar),
    ...auditHandlers(dependencies),
    ...devHandlers(dependencies)
  }
}
