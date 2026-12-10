import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"
import type { Db } from "./database"

/** One forward-only schema change. Versions run 1, 2, 3, ... and a shipped migration is never edited. */
export interface Migration {
  version: number
  name: string
  sql: string
  /** Whether it erases content, as a deletion would: the copy taken before it then holds what it erased, so it counts as an erasure. */
  erases?: boolean
}

export interface MigrateOptions {
  /** Called once, before the first pending migration, and only when the database already has a schema. */
  beforeMigrate?: () => void
  /** Called inside the transaction of each migration that erases, after its SQL; never for a database that had no schema. */
  onErasure?: () => void
  logger: Logger
}

/**
 * Applies the migrations the database has not seen, each in its own transaction, and returns the versions before and after.
 * References between tables are checked at the end of each migration, not during it, so a table others refer to can be rebuilt.
 */
export function migrate(
  db: Db,
  migrations: readonly Migration[],
  { beforeMigrate, onErasure, logger }: MigrateOptions
): { from: number; to: number } {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new KurokoError(
        `migration ${migration.name} at position ${index + 1} has version ${migration.version}; versions must run 1, 2, 3, ...`
      )
    }
  })
  const from = schemaVersion(db)
  const to = migrations.length
  if (from < 0) throw new KurokoError(`database schema version ${from} is negative; Kuroko did not write this file`)
  if (from > to) {
    throw new KurokoError(
      `database schema version ${from} is newer than this build's newest migration ${to}; a newer Kuroko wrote this file`
    )
  }

  const pending = migrations.slice(from)
  if (pending.length === 0) return { from, to }
  suspendForeignKeys(db)
  try {
    if (from > 0) beforeMigrate?.()
    // A new database held nothing a migration could erase.
    const afterErasing = from > 0 ? onErasure : undefined
    for (const migration of pending) {
      if (!apply(db, migration, afterErasing)) continue
      logger.info("store", "migration_applied", { version: migration.version, name: migration.name })
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON")
  }
  return { from, to }
}

/** The version of the newest migration applied to the database; 0 for a file with no schema yet. */
export function schemaVersion(db: Db): number {
  const row = db.get<{ user_version: number }>("PRAGMA user_version")
  if (row === undefined) throw new KurokoError("PRAGMA user_version returned no row")
  return row.user_version
}

// With enforcement on, dropping a table to rebuild it deletes or unlinks every row that refers to it, without an error.
function suspendForeignKeys(db: Db): void {
  db.exec("PRAGMA foreign_keys = OFF")
  // Inside a transaction the engine ignores that statement and says nothing, so the setting is read back.
  if (db.get<{ foreign_keys: number }>("PRAGMA foreign_keys")?.foreign_keys !== 0) {
    throw new KurokoError("migrations cannot run inside a transaction: foreign-key enforcement cannot be switched off there")
  }
}

/** Applies one migration and says whether it did: false when the database had it already. */
function apply(db: Db, migration: Migration, onErasure: (() => void) | undefined): boolean {
  try {
    return db.transaction(() => {
      // Read again now that the write lock is held: another process may have applied it since the version was first read.
      if (schemaVersion(db) >= migration.version) return false
      db.exec(migration.sql)
      assertReferencesIntact(db)
      if (migration.erases === true) onErasure?.()
      db.exec(`PRAGMA user_version = ${migration.version}`)
      return true
    })
  } catch (err) {
    throw new KurokoError(`migration ${migration.version} (${migration.name}) failed and was rolled back`, { cause: err })
  }
}

function assertReferencesIntact(db: Db): void {
  const dangling = db.all<{ table: string }>("PRAGMA foreign_key_check")
  if (dangling.length === 0) return
  const tables = [...new Set(dangling.map((row) => row.table))].sort()
  throw new KurokoError(`${dangling.length} rows refer to rows that are gone, in ${tables.join(", ")}`)
}
