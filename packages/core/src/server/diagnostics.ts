import type { MethodResult } from "@kuroko/protocol"
import { isoTime } from "../ingest/encoding"
import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import type { AllowList } from "../platform/http"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { accountFacts, databaseFacts, jobFacts, modelCallFacts, speechFacts } from "../store/diagnostics"
import { readSettings } from "../store/settings"
import { countVectors, findVectorIndex } from "../store/vectors"
import { logBytes } from "./doctor"
import type { ServiceHandlers } from "./rpc"

type Report = MethodResult<"diagnostics.report">

/** How far back the report's model calls and streams go: seven days. */
export const REPORT_DAYS_MS = 7 * 86_400_000

export interface DiagnosticsDependencies {
  db: Db
  clock: Clock
  logger: Logger
  models: Pick<ModelRunner, "embedding">
  allowList: Pick<AllowList, "hosts">
  /** The hosts Kuroko's own tables name: the model providers', the speech-to-text providers' and the sources'. */
  knownHosts: readonly string[]
}

/** The method that tells what the core holds and how it is set up, for a diagnostics export, and never what anybody said. */
export function diagnosticsHandlers(dependencies: DiagnosticsDependencies): Pick<ServiceHandlers, "diagnostics.report"> {
  const { db, clock, logger } = dependencies
  return {
    "diagnostics.report"() {
      const startedAt = clock.monotonic()
      const now = clock.now()
      const since = isoTime(now - REPORT_DAYS_MS)
      const report: Report = {
        store: { ...databaseFacts(db), logBytes: logBytes(db) },
        jobs: jobFacts(db),
        accounts: accountFacts(db, isoTime(now)),
        settings: settingFacts(db, logger),
        modelCalls: modelCallFacts(db, since),
        speech: speechFacts(db, since),
        vectors: vectorFacts(dependencies),
        ...hostFacts(dependencies)
      }
      logger.info("diagnostics", "reported", { ms: Math.round(clock.monotonic() - startedAt) })
      return report
    }
  }
}

/**
 * The settings the report holds, and the only way one reaches it: a text is given as its length or its count, and an
 * address as the name of the provider or the source it replaces.
 */
function settingFacts(db: Db, logger: Logger): Report["settings"] {
  const settings = readSettings(db, logger)
  return {
    roles: settings["models.roles"],
    embedding: settings["models.embedding"],
    sttProvider: settings["stt.provider"],
    keyterms: settings["stt.keyterms"],
    ownTerms: settings["stt.ownTerms"].length,
    blockedTerms: settings["stt.blockedTerms"].length,
    withdraw: settings["answer.withdraw"],
    notesLength: settings["answer.notes"].length,
    endpoints: {
      models: Object.keys(settings["models.endpoints"]).sort(),
      stt: Object.keys(settings["stt.endpoints"]).sort(),
      sources: Object.keys(settings["sources.endpoints"]).sort()
    }
  }
}

/** The embedding model in use and its vectors, counted as health counts them; null while no model embeds. */
function vectorFacts({ db, models }: DiagnosticsDependencies): Report["vectors"] {
  const embedding = models.embedding()
  if (embedding === null) return null
  const index = findVectorIndex(db, embedding)
  const { embedded, waiting } = index === undefined ? { embedded: 0, waiting: 0 } : countVectors(db, index)
  return { model: embedding.model, dimensions: embedding.dimensions, embedded, waiting }
}

/**
 * The hosts the core may reach that Kuroko's own tables name, how many others it may reach, and every host those tables
 * name: the host of an address the user set in place of a provider's or a source's own is counted and never named.
 */
function hostFacts({ allowList, knownHosts }: DiagnosticsDependencies): Pick<Report, "hosts" | "otherHosts" | "knownHosts"> {
  const allowed = allowList.hosts()
  const known = new Set(knownHosts)
  const hosts = allowed.filter((host) => known.has(host)).sort()
  return { hosts, otherHosts: allowed.length - hosts.length, knownHosts: [...known].sort() }
}
