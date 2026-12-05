import fs from "node:fs"
import path from "node:path"
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { getLoadablePath } from "sqlite-vec"
import { KurokoError } from "../platform/errors"
import type { Logger } from "../platform/logger"

/**
 * A value SQLite can hold. A number is always bound as REAL and a bigint as INTEGER: an INTEGER column converts a
 * whole number by itself, but a table that insists on integers, such as a vec0 rowid, needs a bigint.
 */
export type SqlValue = null | number | bigint | string | Uint8Array

/** The one connection to Kuroko's database file. Integers are read as numbers; one beyond the safe range throws. */
export interface Db {
  /** Runs one or more statements that take no parameters and return no rows. */
  exec(sql: string): void
  /**
   * Runs one statement; the engine ignores anything after the first, so use `exec` for a script.
   * `lastInsertRowid` is the row id of the connection's latest insert; reading one beyond the safe range throws.
   */
  run(sql: string, ...params: SqlValue[]): { changes: number; readonly lastInsertRowid: number }
  /** Returns the first row. The row type is the caller's claim about the query; nothing checks it. */
  get<T extends object>(sql: string, ...params: SqlValue[]): T | undefined
  all<T extends object>(sql: string, ...params: SqlValue[]): T[]
  /**
   * Runs fn inside a transaction: commits when it returns, rolls back when it throws. Nested calls use savepoints.
   * Once a failed statement has ended the whole transaction, everything fn goes on to run here throws instead.
   */
  transaction<T>(fn: () => T): T
  /** Whether the vector extension loaded; keyword search works without it. */
  readonly vectorSearch: boolean
  readonly file: string
  /** Closes the connection; closing it again does nothing. */
  close(): void
}

export interface OpenDatabaseOptions {
  file: string
  /** The sqlite-vec library to load: undefined finds the installed package's, null loads none. */
  vecExtensionPath?: string | null
  logger: Logger
}

const FILE_MODE = 0o600
const SAVEPOINT = "nested_transaction"
const BUSY_TIMEOUT_MS = 5000
// The busy timeout comes first so that switching the journal mode waits for a lock instead of failing.
const OPEN_PRAGMAS = [
  `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`,
  "PRAGMA journal_mode = WAL",
  "PRAGMA synchronous = NORMAL",
  "PRAGMA foreign_keys = ON",
  // What is deleted is overwritten, so that a text erased from the log or the chunks is not left in the file.
  "PRAGMA secure_delete = ON",
  // A row that REPLACE removes fires its table's delete triggers too: without this the append-only log could be overwritten.
  "PRAGMA recursive_triggers = ON"
].join("; ")

/** Opens the database file, creating it for its owner only, and applies the connection settings Kuroko relies on. */
export function openDatabase({ file, vecExtensionPath, logger }: OpenDatabaseOptions): Db {
  const database = openConnection(file, vecExtensionPath !== null)
  const vectorSearch = vecExtensionPath !== null && loadVectorExtension(database, vecExtensionPath, logger)
  const statements = new Map<string, StatementSync>()
  const prepare = (sql: string): StatementSync => {
    const cached = statements.get(sql)
    if (cached !== undefined) return cached
    const statement = database.prepare(sql)
    statements.set(sql, statement)
    return statement
  }
  let transactionDepth = 0
  // A conflict clause, a trigger or a full disk can end the whole transaction from inside one statement. What the
  // callback ran next would be committed statement by statement, although the transaction is about to report a failure.
  const assertTransactionAlive = (): void => {
    if (transactionDepth > 0 && !database.isTransaction) {
      throw new KurokoError("an earlier error ended this transaction, so nothing more can run inside it")
    }
  }

  return {
    file,
    vectorSearch,
    exec(sql) {
      assertTransactionAlive()
      database.exec(sql)
    },
    run(sql, ...params) {
      assertTransactionAlive()
      const { changes, lastInsertRowid } = prepare(sql).run(...params)
      return {
        changes: Number(changes),
        // Checked on reading, not here: by now the statement has run, and the id may be an earlier insert's.
        get lastInsertRowid() {
          return toSafeNumber("lastInsertRowid", lastInsertRowid)
        }
      }
    },
    get<T extends object>(sql: string, ...params: SqlValue[]) {
      assertTransactionAlive()
      return prepare(sql).get(...params) as T | undefined
    },
    all<T extends object>(sql: string, ...params: SqlValue[]) {
      assertTransactionAlive()
      return prepare(sql).all(...params) as T[]
    },
    transaction(fn) {
      assertTransactionAlive()
      transactionDepth += 1
      try {
        return runTransaction(database, logger, fn, assertTransactionAlive)
      } finally {
        transactionDepth -= 1
      }
    },
    close() {
      statements.clear()
      if (database.isOpen) database.close()
    }
  }
}

/**
 * Copies the write-ahead log into the database file and empties the log, and says whether it did: not while another
 * connection reads or writes, which it does not wait for. No transaction can hold a checkpoint: inside one it throws.
 */
export function truncateLog(db: Db): boolean {
  // Emptying the log waits for whoever still reads it, for as long as the busy timeout lets it, and nothing else runs meanwhile.
  db.exec("PRAGMA busy_timeout = 0")
  try {
    return db.get<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)")?.busy === 0
  } finally {
    db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  }
}

function openConnection(file: string, allowExtension: boolean): DatabaseSync {
  // SQLite reads a name such as ":memory:" as something other than a file, and the steps below would still create one.
  if (!path.isAbsolute(file)) {
    throw new KurokoError(
      `database file "${path.basename(file)}" was not given as an absolute path; an in-memory database is not supported`
    )
  }
  // SQLite gives the -wal and -shm files the database file's mode, so fixing it here covers all three.
  fs.closeSync(fs.openSync(file, "a", FILE_MODE))
  fs.chmodSync(file, FILE_MODE)
  const database = new DatabaseSync(file, { allowExtension })
  try {
    database.exec(OPEN_PRAGMAS)
  } catch (err) {
    database.close()
    throw err
  }
  return database
}

/**
 * Loads sqlite-vec into a connection and says whether it worked; either way the connection loads no library after this.
 * `vecExtensionPath` is the library's file, the installed package's own when undefined.
 */
export function loadVectorExtension(database: DatabaseSync, vecExtensionPath: string | undefined, logger: Logger): boolean {
  let extensionFile: string | undefined
  try {
    extensionFile = vecExtensionPath ?? getLoadablePath()
    database.loadExtension(extensionFile)
    return true
  } catch {
    // The error text holds the full path, so only the file name is logged; keyword search works without vectors.
    logger.warn("store", "vector_search_unavailable", { file: extensionFile === undefined ? null : path.basename(extensionFile) })
    return false
  } finally {
    database.enableLoadExtension(false)
  }
}

function runTransaction<T>(database: DatabaseSync, logger: Logger, fn: () => T, assertAlive: () => void): T {
  const nested = database.isTransaction
  database.exec(nested ? `SAVEPOINT ${SAVEPOINT}` : "BEGIN IMMEDIATE")
  try {
    const result = fn()
    if (isThenable(result)) {
      // Nothing else holds this promise, so its rejection is reported here instead of surfacing as an unhandled one.
      void Promise.resolve(result).catch((err: unknown) => {
        logger.warn("store", "transaction_promise_rejected", { error: err instanceof Error ? err.name : typeof err })
      })
      throw new KurokoError("a transaction callback returned a promise; its work would finish after the transaction ends")
    }
    assertAlive()
    database.exec(nested ? `RELEASE ${SAVEPOINT}` : "COMMIT")
    return result
  } catch (err) {
    // A failed statement may already have ended the transaction, and a second rollback would hide the real error.
    if (database.isTransaction) database.exec(nested ? `ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}` : "ROLLBACK")
    throw err
  }
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && "then" in value && typeof value.then === "function"
}

function toSafeNumber(name: string, value: number | bigint): number {
  const result = Number(value)
  if (!Number.isSafeInteger(result)) {
    // The value itself may already be rounded, so the message does not print it.
    throw new KurokoError(`${name} is outside [${Number.MIN_SAFE_INTEGER}, ${Number.MAX_SAFE_INTEGER}], so a number cannot hold it exactly`)
  }
  return result
}
