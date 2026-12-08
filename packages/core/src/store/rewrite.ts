import fs from "node:fs"
import type { Db } from "./database"

/** How many pages one step of a full-text index's merge writes: under 100 ms over 300,000 chunks, measured. */
export const MERGE_PAGES = 250
/** The most steps one rewrite gives the merges before it waits for the next run. */
export const MERGE_STEPS_AT_MOST = 1_000
/** The row id of the made-up entry that gives an index a second segment to merge: the store's row ids start at 1. */
export const MERGE_SPACER_ROWID = -1
/** The made-up entry's one word, which no text holds. */
export const MERGE_SPACER_WORD = "zzmergespacer"

// Found by what made them, so that an index a later migration adds is merged too.
const FULL_TEXT_INDEXES =
  "SELECT name FROM sqlite_schema WHERE type = 'table' AND sql LIKE 'CREATE VIRTUAL TABLE % USING fts5%' ORDER BY name"

/** What finds, writes and deletes the made-up entry of one index, and the values it is indexed with. */
interface Spacer {
  find: string
  write: string
  remove: string
  values: string[]
}

/** The names of the database's full-text indexes, in order. */
export function fullTextIndexes(db: Db): string[] {
  return db.all<{ name: string }>(FULL_TEXT_INDEXES).map((index) => index.name)
}

/**
 * Rewrites each full-text index whole as one segment, a step at a time, which leaves no page started by a deleted word: a made-up
 * entry written first makes a second segment, since a merge leaves an index of one segment as it is, and goes once the merge ends.
 * Resolves to whether all are merged: false once `between`, asked after each step with more to do, says stop, or `mostSteps` steps ran.
 */
export async function mergeFullTextIndexes(db: Db, between: () => Promise<boolean>, mostSteps = MERGE_STEPS_AT_MOST): Promise<boolean> {
  let steps = 0
  for (const index of fullTextIndexes(db)) {
    const spacer = spacerOf(db, index)
    // One that a stopped or cut-short call left: a second entry at its row id would outlive the deletion after the merge.
    removeSpacer(db, spacer)
    // A statement of its own: its commit writes the entry as a segment of its own.
    db.run(spacer.write, ...spacer.values)
    for (;;) {
      if (steps >= mostSteps) return false
      steps += 1
      if (!mergeStep(db, index)) break
      if (!(await between())) return false
    }
    removeSpacer(db, spacer)
  }
  return true
}

/** Writes the database file anew from its live rows (VACUUM): what a rebuilt page kept of a deleted entry is gone after it. */
export function rewriteDatabase(db: Db): void {
  db.exec("VACUUM")
}

/** Whether a disk with `freeBytes` free can hold a rewrite of `databaseBytes`: a temporary copy and the log, each as large. */
export function hasRoomToRewrite(databaseBytes: number, freeBytes: number): boolean {
  return freeBytes >= 2 * databaseBytes
}

/** The bytes free to its owner on the disk that holds `folder`. */
export function freeBytesAt(folder: string): number {
  const { bavail, bsize } = fs.statfsSync(folder)
  return bavail * bsize
}

function spacerOf(db: Db, index: string): Spacer {
  const name = quoted(index)
  const columns = db.all<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", index).map((column) => quoted(column.name))
  // An index of external content deletes an entry only by the very values it holds, so the entry's are constants.
  const values = columns.map((_, column) => (column === columns.length - 1 ? MERGE_SPACER_WORD : ""))
  const marks = columns.map(() => "?").join(", ")
  return {
    find: `SELECT count(*) AS n FROM ${name} WHERE ${name} MATCH ? AND rowid = ${MERGE_SPACER_ROWID}`,
    write: `INSERT INTO ${name}(rowid, ${columns.join(", ")}) VALUES (${MERGE_SPACER_ROWID}, ${marks})`,
    remove: `INSERT INTO ${name}(${name}, rowid, ${columns.join(", ")}) VALUES ('delete', ${MERGE_SPACER_ROWID}, ${marks})`,
    values
  }
}

// Only an entry that is there may be deleted: deleting one the index does not hold would leave its counts wrong.
function removeSpacer(db: Db, { find, remove, values }: Spacer): void {
  if ((db.get<{ n: number }>(find, MERGE_SPACER_WORD)?.n ?? 0) > 0) db.run(remove, ...values)
}

/** Runs one step of an index's merge, and says whether it left more to do. */
function mergeStep(db: Db, index: string): boolean {
  const before = totalChanges(db)
  db.run(`INSERT INTO ${quoted(index)}(${quoted(index)}, rank) VALUES ('merge', -${MERGE_PAGES})`)
  // A step that finds nothing left to merge changes fewer than two rows.
  return totalChanges(db) - before >= 2
}

function totalChanges(db: Db): number {
  return db.get<{ n: number }>("SELECT total_changes() AS n")?.n ?? 0
}

function quoted(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}
