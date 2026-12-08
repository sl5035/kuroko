import fs from "node:fs"
import type { DoctorCheck, DoctorCodes } from "@kuroko/protocol"
import type { ModelRunner } from "../models/types"
import type { Clock } from "../platform/clock"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import type { Db } from "../store/database"
import { schemaVersion } from "../store/migrate"
import { countVectors, findVectorIndex } from "../store/vectors"
import type { ServiceHandlers } from "./rpc"

export interface DoctorDependencies {
  /** The database: `db.file` names its file, whose log file's size is reported beside it. */
  db: Db
  /** Whether the vector extension loaded: without it nothing is searched by meaning. */
  vectorSearch: boolean
  models: Pick<ModelRunner, "embedding">
  clock: Clock
  logger: Logger
}

type Check = (dependencies: DoctorDependencies) => DoctorCheck

/** The methods that run the doctor's checks: each says a status and a code, and none stores anything. */
export function doctorHandlers(dependencies: DoctorDependencies): Pick<ServiceHandlers, "doctor.run"> {
  const { clock, logger } = dependencies

  function logged(check: Check): DoctorCheck {
    const startedAt = clock.monotonic()
    const found = check(dependencies)
    const { id, status, code } = found
    // What the check came to, and none of its fields: those are for whoever asked, and may name a model.
    logger.info("doctor", "checked", { id, status, code, ms: Math.round(clock.monotonic() - startedAt) })
    return found
  }

  return {
    "doctor.run": () => ({ checks: [storeCheck, vectorsCheck].map(logged) })
  }
}

function storeCheck({ db }: DoctorDependencies): DoctorCheck {
  return doctorCheck("store", "ok", "store_ok", {
    schemaVersion: schemaVersion(db),
    databaseBytes: databaseBytes(db),
    logBytes: logBytes(db)
  })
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
function logBytes(db: Db): number {
  return fs.statSync(`${db.file}-wal`, { throwIfNoEntry: false })?.size ?? 0
}
