import fs from "node:fs"
import { type DoctorCheck, type DoctorCodes, RpcError } from "@kuroko/protocol"
import type { ConnectorSeams } from "../ingest/accounts"
import type { ProviderRegistry } from "../models/registry"
import type { ModelRunner } from "../models/types"
import { KurokoError } from "../platform/errors"
import type { Db } from "../store/database"
import { schemaVersion } from "../store/migrate"
import { countVectors, findVectorIndex } from "../store/vectors"
import { modelKeyChecks } from "./doctorModels"
import { sourceChecks } from "./doctorSources"
import { speechKeyCheck } from "./doctorSpeech"
import type { ServiceHandlers } from "./rpc"
import type { SessionService } from "./session"
import type { SttChoice } from "./stt"

/** How long a check that asks a provider or a source has, from its start: less than the 15 seconds a window waits for any call. */
export const DOCTOR_LIMIT_MS = 10_000
/** How far this Mac's clock may stand from a server's, either way, before the clock check warns. */
export const CLOCK_WARN_MS = 60_000
/** How far this Mac's clock may stand from a server's, either way, before the clock check fails. */
export const CLOCK_FAIL_MS = 300_000
/** How old a server's time may be and still be compared: an older one says nothing of this Mac's clock now. */
export const SERVER_TIME_KEPT_MS = 3_600_000

/** What the doctor reads and asks through: what builds each account's connector, whose `http` also keeps servers' clocks, and these. */
export interface DoctorDependencies extends ConnectorSeams {
  /** The database: `db.file` names its file, whose log file's size is reported beside it. */
  db: Db
  /** Whether the vector extension loaded: without it nothing is searched by meaning. */
  vectorSearch: boolean
  models: Pick<ModelRunner, "embedding">
  /** What builds each model provider's client with its key, whose list of models tries the key. */
  providers: Pick<ProviderRegistry, "get">
  /** The speech-to-text provider a meeting would use, whose key is tried there. */
  stt: SttChoice
  /** Where the meeting session stands: while a meeting is in session no table is checked and no speech-to-text stream is opened. */
  sessionService: Pick<SessionService, "standing">
}

type Check = (dependencies: DoctorDependencies) => DoctorCheck

/** The methods that run the doctor's checks: each says a status and a code, and none stores anything. */
export function doctorHandlers(dependencies: DoctorDependencies): Pick<ServiceHandlers, "doctor.run" | "doctor.checkStore"> {
  const { clock, logger } = dependencies

  /** Logs what a check that began at `startedAt` came to, once it has ended. */
  function ended(found: DoctorCheck, startedAt: number): DoctorCheck {
    const { id, status, code } = found
    // What the check came to, and none of its fields: those are for whoever asked, and may name a model.
    logger.info("doctor", "checked", { id, status, code, ms: Math.round(clock.monotonic() - startedAt) })
    return found
  }

  function logged(check: Check): DoctorCheck {
    const startedAt = clock.monotonic()
    return ended(check(dependencies), startedAt)
  }

  /**
   * Runs the checks that ask a provider or a source side by side until each has ended, by the limit at the latest or once
   * the caller has gone, and logs each as it ends. Each model provider's key comes first, then the speech key's, then each account's.
   */
  async function askedChecks(caller: AbortSignal): Promise<DoctorCheck[]> {
    const startedAt = clock.monotonic()
    const limit = new AbortController()
    const cancelLimit = clock.setTimeout(() => limit.abort(), DOCTOR_LIMIT_MS)
    const signal = AbortSignal.any([caller, limit.signal])
    try {
      const asked: Promise<DoctorCheck | undefined>[] = [
        ...modelKeyChecks(dependencies, signal),
        speechKeyCheck(dependencies, signal),
        ...sourceChecks(dependencies, signal)
      ]
      // Each is logged as it ends, and keeps its place in the answer whenever that was.
      const checks = await Promise.all(
        asked.map((asking) => asking.then((found) => (found === undefined ? [] : [ended(found, startedAt)])))
      )
      return checks.flat()
    } finally {
      cancelLimit()
    }
  }

  return {
    async "doctor.run"(_params, { signal }) {
      const store = logged(storeCheck)
      const vectors = logged(vectorsCheck)
      const asked = await askedChecks(signal)
      return { checks: [store, vectors, logged(clockCheck), ...asked] }
    },
    async "doctor.checkStore"(_params, { signal }) {
      const startedAt = clock.monotonic()
      return { check: ended(await tablesCheck(dependencies, signal), startedAt) }
    }
  }
}

function storeCheck({ db }: DoctorDependencies): DoctorCheck {
  return doctorCheck("store", "ok", "store_ok", {
    schemaVersion: schemaVersion(db),
    databaseBytes: databaseBytes(db),
    logBytes: logBytes(db)
  })
}

/**
 * Has SQLite check each table with its indexes, one table at a time and in the order of their names, until one is found
 * damaged. The event loop has a turn between two tables, so a meeting begun or a caller gone meanwhile stops the walk.
 */
async function tablesCheck({ db, clock, sessionService }: DoctorDependencies, signal: AbortSignal): Promise<DoctorCheck> {
  // A virtual table keeps its rows in tables of its own, which are checked in its place.
  const tables = db.all<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' AND rootpage > 0 ORDER BY name")
  for (const [checked, { name }] of tables.entries()) {
    if (signal.aborted) throw new RpcError("cancelled", `the caller's connection closed after ${checked} of ${tables.length} tables`)
    if (sessionService.standing().state !== "idle") return doctorCheck("store", "unknown", "meeting_live")
    if (!isSound(db, name)) return doctorCheck("store", "fail", "store_damaged", { table: name })
    await clock.turn()
  }
  return doctorCheck("store", "ok", "store_checked", { tables: tables.length })
}

/** Whether SQLite finds a table and its indexes sound: its check answers with the one row "ok". */
function isSound(db: Db, table: string): boolean {
  try {
    const found = db.all<{ quick_check: string }>(`PRAGMA quick_check("${table.replaceAll('"', '""')}")`)
    return found.length === 1 && found[0]?.quick_check === "ok"
  } catch {
    // SQLite gives up on a page it cannot read at all, and that table is as damaged as one whose faults it lists.
    return false
  }
}

function vectorsCheck({ db, vectorSearch, models }: DoctorDependencies): DoctorCheck {
  if (!vectorSearch) return doctorCheck("vectors", "warn", "vectors_off")
  const embedding = models.embedding()
  if (embedding === null) return doctorCheck("vectors", "warn", "no_embedding_model")
  // Counted as health counts them: a model nothing was embedded with yet has no index, and so no vectors.
  const index = findVectorIndex(db, embedding)
  const { embedded, waiting } = index === undefined ? { embedded: 0, waiting: 0 } : countVectors(db, index)
  return doctorCheck("vectors", "ok", "vectors_ok", { model: embedding.model, embedded, waiting })
}

/**
 * Holds this Mac's clock to the time a server last told in a reply, if it told it in the last hour by this Mac's clock: one
 * told longer ago, or at a moment the clock has not reached since it was set back, says nothing of the clock now.
 */
function clockCheck({ http, clock }: DoctorDependencies): DoctorCheck {
  const told = http.serverTime()
  const now = clock.now()
  if (told === null || told.at > now || now - told.at >= SERVER_TIME_KEPT_MS) return doctorCheck("clock", "unknown", "no_server_time")
  const { host, macAheadMs } = told
  const apart = Math.abs(macAheadMs)
  if (apart < CLOCK_WARN_MS) return doctorCheck("clock", "ok", "clock_ok", { host, macAheadMs })
  if (apart < CLOCK_FAIL_MS) return doctorCheck("clock", "warn", "clock_off", { host, macAheadMs })
  return doctorCheck("clock", "fail", "clock_wrong", { host, macAheadMs })
}

/** A check of one of the core's kinds, with a code the typecheck holds to that kind's list. */
function doctorCheck<Kind extends keyof DoctorCodes>(
  id: Kind,
  status: DoctorCheck["status"],
  code: DoctorCodes[Kind],
  fields: DoctorCheck["fields"] = {}
): DoctorCheck {
  return { id, status, code, fields }
}

/** The database's size as SQLite counts its pages: those still in the log file are counted too. */
function databaseBytes(db: Db): number {
  const row = db.get<{ bytes: number }>("SELECT page_count * page_size AS bytes FROM pragma_page_count(), pragma_page_size()")
  if (row === undefined) throw new KurokoError("PRAGMA page_count and page_size returned no row")
  return row.bytes
}

/** The size of the write-ahead log SQLite keeps beside the database's file: nothing while it keeps none. */
export function logBytes(db: Db): number {
  return fs.statSync(`${db.file}-wal`, { throwIfNoEntry: false })?.size ?? 0
}
