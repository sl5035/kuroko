import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { onTestFinished } from "vitest"
import type { Db, SqlValue } from "../../src/store/database"

/** Makes a folder under the system's temporary directory and removes it when the current test finishes. */
export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuroko-store-"))
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

/** Closes the database when the current test finishes. */
export function closing(db: Db): Db {
  onTestFinished(() => db.close())
  return db
}

/** Returns what the function throws, or undefined when it returns normally. */
export function thrownBy(fn: () => unknown): unknown {
  try {
    fn()
  } catch (err) {
    return err
  }
  return undefined
}

/** The permission bits as octal digits, such as "600". */
export function fileMode(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8)
}

/**
 * A connection that notes each statement run on it with what was bound to it, and passes the call on to the real connection:
 * `ran` can be read after an asynchronous walk has been awaited.
 */
export function notingDb(db: Db): { noting: Db; ran: { sql: string; params: SqlValue[] }[] } {
  const ran: { sql: string; params: SqlValue[] }[] = []
  const noting: Db = {
    ...db,
    run(sql: string, ...params: SqlValue[]) {
      ran.push({ sql, params })
      return db.run(sql, ...params)
    },
    get<T extends object>(sql: string, ...params: SqlValue[]): T | undefined {
      ran.push({ sql, params })
      return db.get<T>(sql, ...params)
    },
    all<T extends object>(sql: string, ...params: SqlValue[]): T[] {
      ran.push({ sql, params })
      return db.all<T>(sql, ...params)
    }
  }
  return { noting, ran }
}

/**
 * The steps the engine takes for every statement `work` runs, as one line. The statements are the function's own: it is
 * handed a connection that notes each one with what was bound to it and passes the call on to the real connection.
 */
export function planOf(db: Db, work: (noting: Db) => unknown): string {
  const { noting, ran } = notingDb(db)
  work(noting)
  return ran
    .map(({ sql, params }) =>
      db
        .all<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...params)
        .map((step) => step.detail)
        .join(" | ")
    )
    .join(" || ")
}
