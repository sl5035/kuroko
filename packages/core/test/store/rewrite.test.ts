import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { searchVectors } from "../../src/index/vectors"
import { drain } from "../../src/ingest/jobs"
import { TRUNCATE_QUIET_MS, truncationHandlers } from "../../src/ingest/truncate"
import { seededRandom } from "../../src/platform/random"
import { deleteChunksFrom, fullTable, openDatabase, truncateLog, writeChunk, type Db, type VectorIndex } from "../../src/store"
import {
  freeBytesAt,
  fullTextIndexes,
  hasRoomToRewrite,
  MERGE_PAGES,
  MERGE_SPACER_ROWID,
  MERGE_SPACER_WORD,
  mergeFullTextIndexes,
  rewriteDatabase
} from "../../src/store/rewrite"
import { MemoryLogger, type FakeClock } from "../../src/testing/index"
import { chunkOf, embedded, openVectorBench, storedVectors, wordIndex, wordVector } from "../index/support"
import { ACCOUNT, append, at, deriveQueued, issue, openBench, removal, type Bench } from "../ingest/support"
import { availableBytes } from "../platform/support"
import { insert, rowsOf, tableNames } from "./migrations/support"
import { closing, tempDir } from "./support"

const LETTERS = "abcdefghijklmnopqrstuvwxyz"

/** Word `k` of the made-up item `n`, which no other item's text holds. */
function wordOf(n: number, k: number): string {
  return `w${String(k).padStart(3, "0")}item${String(n).padStart(3, "0")}`
}

function wordsOf(n: number): string[] {
  return Array.from({ length: 120 }, (_, k) => wordOf(n, k))
}

function itemOf(n: number): SourceEvent {
  return issue(`issue-${n}`, { key: `OPS-${n}`, title: `Rota ${n}`, text: wordsOf(n).join(" "), createdAt: at(1) }, { occurredAt: at(1) })
}

/** Deletes item `n` as its source would, and empties the log by the job the deletion asked for. */
async function deleteItem(bench: Bench, n: number): Promise<void> {
  append(bench, [removal("tombstone", itemOf(n), at(5))])
  bench.clock.advance(TRUNCATE_QUIET_MS)
  expect(await drain(bench, truncationHandlers(bench))).toEqual({ done: 1, failed: 0 })
}

/** Sixty items, each appended and cut alone, so that the keyword index has segments of its own; then item 1 deleted. */
async function sixtyItemsOneDeleted(): Promise<Bench> {
  const bench = openBench()
  for (let n = 0; n < 60; n += 1) {
    append(bench, [itemOf(n)])
    await deriveQueued(bench)
  }
  await deleteItem(bench, 1)
  return bench
}

/**
 * A thousand chunks of an item's words each, forty to a transaction, then item 6's deleted and the log emptied: the keyword
 * index is about 300 pages, so its merge takes more than one step.
 */
function thousandItemsOneDeleted(): Bench {
  const bench = openBench()
  for (let first = 0; first < 1_000; first += 40) {
    bench.db.transaction(() => {
      for (let n = first; n < first + 40; n += 1) writeChunk(bench.db, chunkOf(wordsOf(n).join(" "), { id: `item-${n}` }))
    })
  }
  expect(deleteChunksFrom(bench.db, { accountId: ACCOUNT, source: "gdrive", unitKey: "doc:item-6" }, 0)).toBe(1)
  expect(truncateLog(bench.db)).toBe(true)
  return bench
}

/** The words of item `n` that start a page of the keyword index: its table of page starts keeps each behind the index's digit. */
function pageStarts(db: Db, n: number): string[] {
  const words = new Set(wordsOf(n))
  return db
    .all<{ term: string }>("SELECT CAST(term AS TEXT) AS term FROM chunk_fts_idx ORDER BY term")
    .map((row) => row.term)
    .filter((term) => words.has(term.slice(1)))
}

/** Which of the texts the database file holds, once the log is in it. */
function inFile(db: Db, texts: readonly string[]): string[] {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  const bytes = fs.readFileSync(db.file)
  return texts.filter((text) => bytes.includes(text))
}

/** How many entries of the made-up word each full-text index holds at the made-up entry's row id. */
function madeUpEntries(db: Db): Record<string, number | undefined> {
  return Object.fromEntries(
    fullTextIndexes(db).map((index) => {
      const sql = `SELECT count(*) AS n FROM ${index} WHERE ${index} MATCH ? AND rowid = ${MERGE_SPACER_ROWID}`
      return [index, db.get<{ n: number }>(sql, MERGE_SPACER_WORD)?.n]
    })
  )
}

/** Fails unless each full-text index holds exactly what its table of content holds, which no other check compares. */
function assertIndexesInStep(db: Db): void {
  for (const index of fullTextIndexes(db)) db.exec(`INSERT INTO ${index}(${index}, rank) VALUES ('integrity-check', 1)`)
}

/** How many rows one step of the keyword index's merge changes when nothing was written to the index first. */
function bareMergeStep(db: Db): number {
  const changes = (): number => db.get<{ n: number }>("SELECT total_changes() AS n")?.n ?? 0
  const before = changes()
  db.exec(`INSERT INTO chunk_fts(chunk_fts, rank) VALUES ('merge', -${MERGE_PAGES})`)
  return changes() - before
}

/** A database of `count` empty full-text indexes and nothing else: the merge of each is one step, which finds nothing to merge. */
function emptyIndexes(count: number): Db {
  const db = closing(openDatabase({ file: path.join(tempDir(), "indexes.db"), vecExtensionPath: null, logger: new MemoryLogger() }))
  db.transaction(() => {
    for (let n = 0; n < count; n += 1) db.exec(`CREATE VIRTUAL TABLE words_${n} USING fts5(text, content='')`)
  })
  return db
}

/** Gives the loop its turn and says to go on until its call numbered `stopAt` (the first is 1); `asked` counts its calls. */
function turnsUntil(clock: FakeClock, stopAt?: number): { between: () => Promise<boolean>; asked: () => number } {
  let asked = 0
  return {
    between: async () => {
      await clock.turn()
      asked += 1
      return asked !== stopAt
    },
    asked: () => asked
  }
}

/** What a vector index keeps: the rows a search scans, and the whole vectors. */
function vectorsOf(db: Db, index: VectorIndex): unknown {
  return { scanned: storedVectors(db, index), whole: db.all(`SELECT rowid, embedding FROM ${fullTable(index.name)} ORDER BY rowid`) }
}

describe("fullTextIndexes", () => {
  test("names the full-text indexes of the store as migrated, in order", () => {
    expect(fullTextIndexes(openBench().db)).toEqual(["alias_tri", "chunk_fts"])
  })
})

describe("mergeFullTextIndexes", () => {
  test("a deleted item's words that started pages of the full-text index: the merge takes them out, VACUUM alone does not", async () => {
    const merged = await sixtyItemsOneDeleted()
    const vacuumed = await sixtyItemsOneDeleted()
    const before = [merged, vacuumed].map(({ db }) => ({ kept: pageStarts(db, 1), file: inFile(db, wordsOf(1)) }))

    rewriteDatabase(vacuumed.db)
    const done = await mergeFullTextIndexes(merged.db, turnsUntil(merged.clock).between)

    // Measured on this recipe: two of the deleted item's words start pages of the index, and so stay in the file.
    const kept = { kept: ["0w047item001", "0w100item001"], file: ["w047item001", "w100item001"] }
    expect(before).toEqual([kept, kept])
    expect({ kept: pageStarts(vacuumed.db, 1), file: inFile(vacuumed.db, wordsOf(1)) }).toEqual(kept)
    expect(done).toBe(true)
    expect({ kept: pageStarts(merged.db, 1), file: inFile(merged.db, wordsOf(1)) }).toEqual({ kept: [], file: [] })
    assertIndexesInStep(merged.db)
  })

  test("an erasure after a merge that left one segment: the next merge takes its page-start words out", async () => {
    const bench = await sixtyItemsOneDeleted()
    expect(await mergeFullTextIndexes(bench.db, turnsUntil(bench.clock).between)).toBe(true)
    await deleteItem(bench, 39)
    const before = { kept: pageStarts(bench.db, 39), file: inFile(bench.db, wordsOf(39)), changed: bareMergeStep(bench.db) }

    const done = await mergeFullTextIndexes(bench.db, turnsUntil(bench.clock).between)

    // Measured on this recipe: after the first merge two of item 39's words start pages, and a merge of one segment changes nothing.
    expect(before).toEqual({ kept: ["0w001item039", "0w090item039"], file: ["w001item039", "w090item039"], changed: 1 })
    expect(done).toBe(true)
    expect({ kept: pageStarts(bench.db, 39), file: inFile(bench.db, wordsOf(39)) }).toEqual({ kept: [], file: [] })
    expect(madeUpEntries(bench.db)).toEqual({ alias_tri: 0, chunk_fts: 0 })
    assertIndexesInStep(bench.db)
  })

  test("deletes the made-up entry a run cut short left, and leaves none", async () => {
    const bench = openBench()
    append(bench, [itemOf(0), itemOf(1)])
    await deriveQueued(bench)
    bench.db.run(`INSERT INTO chunk_fts(rowid, title, text) VALUES (${MERGE_SPACER_ROWID}, '', ?)`, MERGE_SPACER_WORD)
    bench.db.run(`INSERT INTO alias_tri(rowid, alias_norm) VALUES (${MERGE_SPACER_ROWID}, ?)`, MERGE_SPACER_WORD)
    const left = madeUpEntries(bench.db)

    const done = await mergeFullTextIndexes(bench.db, turnsUntil(bench.clock).between)

    expect(left).toEqual({ alias_tri: 1, chunk_fts: 1 })
    expect(done).toBe(true)
    expect(madeUpEntries(bench.db)).toEqual({ alias_tri: 0, chunk_fts: 0 })
    assertIndexesInStep(bench.db)
  })

  test("a merge stopped by `between` goes on from there the next time", async () => {
    const bench = thousandItemsOneDeleted()
    const before = { kept: pageStarts(bench.db, 6), file: inFile(bench.db, wordsOf(6)) }

    const first = turnsUntil(bench.clock, 1)
    const stopped = await mergeFullTextIndexes(bench.db, first.between)
    const left = { kept: pageStarts(bench.db, 6), file: inFile(bench.db, wordsOf(6)), entries: madeUpEntries(bench.db) }
    const goneOn = await mergeFullTextIndexes(bench.db, turnsUntil(bench.clock).between)

    // Measured on this recipe: two of the deleted item's words start pages, past the part of the index the first step merges.
    expect(before).toEqual({ kept: ["0w087item006", "0w118item006"], file: ["w087item006", "w118item006"] })
    expect([stopped, first.asked()]).toEqual([false, 1])
    expect(left).toEqual({ ...before, entries: { alias_tri: 0, chunk_fts: 1 } })
    expect(goneOn).toBe(true)
    expect({ kept: pageStarts(bench.db, 6), file: inFile(bench.db, wordsOf(6)) }).toEqual({ kept: [], file: [] })
    expect(madeUpEntries(bench.db)).toEqual({ alias_tri: 0, chunk_fts: 0 })
    assertIndexesInStep(bench.db)
  })

  test("a merge that needs more steps than allowed stops at the number", async () => {
    const counted = thousandItemsOneDeleted()
    const turns = turnsUntil(counted.clock)
    expect(await mergeFullTextIndexes(counted.db, turns.between)).toBe(true)
    // Each index's merge ends with a step that finds nothing left to merge, and `between` is asked after every other step.
    const needed = turns.asked() + fullTextIndexes(counted.db).length
    const enough = thousandItemsOneDeleted()
    const short = thousandItemsOneDeleted()

    const merged = await mergeFullTextIndexes(enough.db, turnsUntil(enough.clock).between, needed)
    const stopped = await mergeFullTextIndexes(short.db, turnsUntil(short.clock).between, needed - 1)

    expect(turns.asked()).toBeGreaterThan(1)
    expect([merged, stopped]).toEqual([true, false])
  })

  test("gives the merges of a run a thousand steps at most, counting the steps that find nothing to merge", async () => {
    // One index needs that many steps only when it is far larger than a test can build; an empty one needs a step.
    const goOn = async (): Promise<boolean> => true

    expect(await mergeFullTextIndexes(emptyIndexes(1_000), goOn)).toBe(true)
    expect(await mergeFullTextIndexes(emptyIndexes(1_001), goOn)).toBe(false)
  })
})

describe("rewriteDatabase", () => {
  test("a deleted text that a rebuilt page kept is gone after the rewrite, and every row is as it was", () => {
    const { db } = openBench()
    const random = seededRandom(13)
    const word = (): string => Array.from({ length: 12 }, () => LETTERS[random.int(LETTERS.length)]).join("")
    const texts: string[] = []
    for (let first = 0; first < 4_000; first += 40) {
      db.transaction(() => {
        for (let n = first; n < first + 40; n += 1) {
          const text = `${word()} ${word()} ${word()}`
          texts.push(text)
          insert(db, "chunk", {
            id: `chunk-${n}`,
            account_id: ACCOUNT,
            source: "slack",
            unit_key: `thread:m${n}`,
            ordinal: 0,
            unit_kind: "thread",
            title: "#launch",
            text,
            spans_json: "[]",
            text_hash: `text-hash-${n}`,
            meta_hash: "meta-hash",
            url: null,
            ts: at(0),
            visibility: "public",
            derivation_id: "derivation-1"
          })
        }
      })
    }
    db.transaction(() => {
      for (let n = 0; n < 4_000; n += 1) if (n % 4 !== 0) db.run("DELETE FROM chunk WHERE id = ?", `chunk-${n}`)
    })
    const deleted = texts.filter((_, n) => n % 4 !== 0)
    const before = { kept: inFile(db, deleted).length, rows: rowsOf(db, tableNames(db)) }

    rewriteDatabase(db)

    // Measured on this recipe, four thousand chunks of three words in transactions of forty and three of every four deleted:
    // two of the deleted texts stay in pages that the deletions rebuilt.
    expect(before.kept).toBe(2)
    expect(inFile(db, deleted)).toEqual([])
    expect(rowsOf(db, tableNames(db))).toEqual(before.rows)
    expect(db.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }])
    assertIndexesInStep(db)
  })

  test("rewrites a store whose vectors were written with the extension, opened without it, and keeps them", () => {
    const bench = openVectorBench()
    const index = wordIndex(bench.db)
    embedded(bench.db, index, chunkOf("keys are rotated every quarter"))
    embedded(bench.db, index, chunkOf("lunch is pizza on friday"))
    const before = vectorsOf(bench.db, index)
    bench.db.close()

    const without = closing(openDatabase({ file: bench.db.file, vecExtensionPath: null, logger: bench.logger }))
    rewriteDatabase(without)
    without.close()

    const db = closing(openDatabase({ file: bench.db.file, logger: bench.logger }))
    expect(without.vectorSearch).toBe(false)
    expect(db.vectorSearch).toBe(true)
    expect(vectorsOf(db, index)).toEqual(before)
    const nearest = searchVectors(db, index, wordVector("keys are rotated every quarter"), { limit: 1 })
    expect(nearest.map((hit) => hit.chunkId)).toEqual(["keys"])
  })
})

describe("hasRoomToRewrite", () => {
  test("asks for twice the database free: a temporary copy and the log, each as large", () => {
    expect([hasRoomToRewrite(100, 199), hasRoomToRewrite(100, 200)]).toEqual([false, true])
  })
})

describe("freeBytesAt", () => {
  test("is the bytes the disk that holds the folder has free for this user, as the system reports them", () => {
    const folder = tempDir()
    // Other processes write and delete files on the disk between the reads, and the report counts whole kibibytes.
    const writtenMeanwhile = 2 ** 30

    const before = availableBytes(folder)
    const free = freeBytesAt(folder)
    const after = availableBytes(folder)

    expect(Number.isSafeInteger(free)).toBe(true)
    expect(free).toBeGreaterThanOrEqual(Math.min(before, after) - writtenMeanwhile)
    expect(free).toBeLessThanOrEqual(Math.max(before, after) + writtenMeanwhile)
  })
})
