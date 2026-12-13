import fs from "node:fs"
import path from "node:path"
import { describe, expect, onTestFinished, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { drain } from "../../src/ingest/jobs"
import { TRUNCATE_QUIET_MS, truncateLogSoon, truncationHandlers } from "../../src/ingest/truncate"
import { recomputeKey } from "../../src/ledger/facts"
import { homePaths, type HomePaths } from "../../src/platform/paths"
import { seededRandom, type Random } from "../../src/platform/random"
import { createBackups, type Backups } from "../../src/server/backups"
import { deleteAliases, insertClaim, startBackupState, type Db } from "../../src/store/index"
import { writeReading } from "../../src/store/notes"
import { MemoryTimeMachine } from "../../src/testing/index"
import { ACCOUNT, append, at, deriveQueued, document, issue, message, openBench, removal, search, type Bench } from "../ingest/support"
import { said } from "../ledger/support"
import { insert } from "../store/migrations/support"
import { tempDir } from "../store/support"

// The folder of Kuroko's own inside the one named, which alone holds the copies there.
const OWN_FOLDER = "Kuroko backups"
const LETTERS = "abcdefghijklmnopqrstuvwxyz"

/** The backups of a bench's store, with the data folder it lies in and the folder named as the second one. */
interface BackingUp extends Bench {
  paths: HomePaths
  named: string
  backups: Backups
}

/**
 * The backups of the bench's store, with a folder of the test's own named as the second one and nothing live under way. They
 * are stopped when the test finishes, before the store is closed.
 */
function backingUp(bench: Bench): BackingUp {
  const named = tempDir()
  const paths = homePaths(path.dirname(path.dirname(bench.db.file)))
  const backups = createBackups({ ...bench, paths, timeMachine: new MemoryTimeMachine(), secondFolder: () => named, idle: () => true })
  onTestFinished(() => backups.stop())
  return { ...bench, paths, named, backups }
}

/** Moves the clock on, and waits for the look that falls due on the way, which runs at the clock's time then. */
async function after(bench: BackingUp, ms: number): Promise<void> {
  bench.clock.advance(ms)
  await bench.backups.settled()
}

/** The name of a backup taken at the clock's time. */
function backupNow(bench: Bench): string {
  return `kuroko-${new Date(bench.clock.now()).toISOString().replace(/[:.]/g, "-")}.db`
}

/** The backups in the data folder, and in Kuroko's folder inside the second one, by name. */
function backupsIn(bench: BackingUp): string[][] {
  return [bench.paths.backupsDir, path.join(bench.named, OWN_FOLDER)].map((folder) => fs.readdirSync(folder).sort())
}

/** A backup's two copies: in the data folder, and in Kuroko's folder inside the second one. */
function copiesOf(bench: BackingUp, name: string): string[] {
  return [path.join(bench.paths.backupsDir, name), path.join(bench.named, OWN_FOLDER, name)]
}

/**
 * Takes the first backup at the first look, a daily one overdue since the store's backups began two days ago, and its copy in
 * the second folder; resolves to its name.
 */
async function dailyBackup(bench: BackingUp): Promise<string> {
  startBackupState(bench.db, new Date(bench.clock.now() - 172_800_000).toISOString())
  bench.backups.start()
  await after(bench, 60_000)
  const daily = backupNow(bench)
  expect(backupsIn(bench)).toEqual([[daily], [daily]])
  return daily
}

/** Empties the log into the file by the job the erasure asked for, once its quiet wait has passed. */
async function emptyLog(bench: Bench): Promise<void> {
  bench.clock.advance(TRUNCATE_QUIET_MS)
  expect(await drain(bench, truncationHandlers(bench))).toEqual({ done: 1, failed: 0 })
}

/**
 * Moves the clock five minutes on, past the quiet wait after an erasure made moments before, and waits for the backups' run then:
 * with the newest backup an hour old or more, the fresh one is due. Resolves to the fresh backup's name.
 */
async function runFiveMinutesOn(bench: BackingUp): Promise<string> {
  await after(bench, 300_000)
  return backupNow(bench)
}

/** Every file under the data folder and under the folder named as the second one. */
function everyFile(bench: BackingUp): string[] {
  return [bench.paths.home, bench.named].flatMap((folder) =>
    fs
      .readdirSync(folder, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => path.join(entry.parentPath, entry.name))
  )
}

/** The words a file holds, in their order. */
function heldBy(file: string, words: readonly string[]): string[] {
  const bytes = fs.readFileSync(file)
  return words.filter((word) => bytes.includes(word))
}

// A made-up text of the chunks, three words of twelve letters, matched inside a lookahead so that no match hides the next.
const MADE_UP_TEXT = /(?=([a-z]{12} [a-z]{12} [a-z]{12}))/g

/** The made-up texts a file holds, in their order: read in one pass, where a search for each of thousands would take seconds. */
function textsHeldBy(file: string, texts: readonly string[]): string[] {
  const found = new Set(Array.from(fs.readFileSync(file).toString("latin1").matchAll(MADE_UP_TEXT), (match) => match[1]))
  return texts.filter((text) => found.has(text))
}

/** The files under either folder that hold any of the words, or any of the made-up texts. */
function filesHoldingAny(bench: BackingUp, words: readonly string[], texts: readonly string[] = []): string[] {
  return everyFile(bench).filter((file) => heldBy(file, words).length > 0 || textsHeldBy(file, texts).length > 0)
}

/** `count` of the items, drawn one at a time and not put back. */
function drawn<Item>(random: Random, items: readonly Item[], count: number): Item[] {
  const left = [...items]
  return Array.from({ length: count }).flatMap(() => left.splice(random.int(left.length), 1))
}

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

/** The words of item `n` that start a page of the keyword index: its table of page starts keeps each behind the index's digit. */
function pageStarts(db: Db, n: number): string[] {
  const words = new Set(wordsOf(n))
  return db
    .all<{ term: string }>("SELECT CAST(term AS TEXT) AS term FROM chunk_fts_idx ORDER BY term")
    .map((row) => row.term)
    .filter((term) => words.has(term.slice(1)))
}

/**
 * Writes four thousand chunks of three made-up words each, forty to a transaction, as short rows straight into the table: the
 * longer rows the store's own calls write were measured to leave no deleted text in a rebuilt page. Returns the texts in order.
 */
function writeMadeUpChunks(db: Db): string[] {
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
  return texts
}

describe("the backups' run after an erasure", () => {
  test("leaves no deleted chunk's text and no word of a deleted item in any file of either folder, though the file kept some in rebuilt pages and in page starts of the index, nor after an item deleted once the index is one segment", async () => {
    const bench = backingUp(openBench())
    for (let n = 0; n < 60; n += 1) {
      append(bench, [itemOf(n)])
      await deriveQueued(bench)
    }
    const texts = writeMadeUpChunks(bench.db)
    const deleted = texts.filter((_, n) => n % 4 !== 0)
    const daily = await dailyBackup(bench)
    expect(copiesOf(bench, daily).map((copy) => [heldBy(copy, wordsOf(1)).length, textsHeldBy(copy, deleted).length])).toEqual([
      [120, 3_000],
      [120, 3_000]
    ])
    // Two hours on, the fresh backup comes five minutes after the erasure, not an hour after the daily one.
    await after(bench, 7_200_000)
    append(bench, [removal("tombstone", itemOf(1), new Date(bench.clock.now()).toISOString())])
    bench.db.transaction(() => {
      for (let n = 0; n < 4_000; n += 1) if (n % 4 !== 0) bench.db.run("DELETE FROM chunk WHERE id = ?", `chunk-${n}`)
      truncateLogSoon(bench)
    })
    await emptyLog(bench)
    // Measured on this recipe, item 1 written before the chunks: one of its words starts a page of the keyword index, and two
    // deleted texts stay in pages the deletions rebuilt.
    const inTheFile = {
      starts: pageStarts(bench.db, 1),
      words: heldBy(bench.db.file, wordsOf(1)),
      texts: textsHeldBy(bench.db.file, deleted)
    }
    expect({ ...inTheFile, texts: inTheFile.texts.length }).toEqual({ starts: ["0w082item001"], words: ["w082item001"], texts: 2 })

    const fresh = await runFiveMinutesOn(bench)

    expect(backupsIn(bench)).toEqual([[fresh], [fresh]])
    expect(filesHoldingAny(bench, wordsOf(1), deleted)).toEqual([])
    expect(search(bench.db, "launch")).toEqual(texts.filter((_, n) => n % 4 === 0))

    // An hour after that run, with nothing written since: the run left the keyword index one segment, which a merge leaves as it is.
    await after(bench, 3_600_000)
    append(bench, [removal("tombstone", itemOf(6), new Date(bench.clock.now()).toISOString())])
    await emptyLog(bench)
    // Measured on this recipe: in the index the run left, one of item 6's words starts a page.
    expect({ starts: pageStarts(bench.db, 6), words: heldBy(bench.db.file, wordsOf(6)) }).toEqual({
      starts: ["0w086item006"],
      words: ["w086item006"]
    })

    const newer = await runFiveMinutesOn(bench)

    expect(backupsIn(bench)).toEqual([[newer], [newer]])
    expect(filesHoldingAny(bench, wordsOf(6))).toEqual([])
  })

  test("leaves no deleted name in any file of either folder, though the file kept one whole", async () => {
    const bench = backingUp(openBench())
    // 72 of 120 names deleted in three batches: drawn with this seed, the file keeps one of them whole.
    const seed = 11
    const names = Array.from({ length: 120 }, (_, n) => ({
      target: `identity-${n}`,
      written: `Wq${seed}x${n}Quokka Plumbob`,
      folded: `fz${seed}y${n}zebra quartz`
    }))
    for (const { target, written, folded } of names) {
      insert(bench.db, "alias", {
        target_kind: "identity",
        target_id: target,
        alias: written,
        alias_norm: folded,
        kind: "name",
        origin: "code"
      })
    }
    const daily = await dailyBackup(bench)
    const every = names.flatMap(({ written, folded }) => [written, folded])
    expect(copiesOf(bench, daily).map((copy) => heldBy(copy, every).length)).toEqual([240, 240])
    await after(bench, 7_200_000)
    const gone = drawn(seededRandom(seed), names, 72)
    for (const batch of [gone.slice(0, 24), gone.slice(24, 48), gone.slice(48)]) {
      bench.db.transaction(() => {
        for (const { target } of batch) deleteAliases(bench.db, "identity", target)
        truncateLogSoon(bench)
      })
      await emptyLog(bench)
    }
    const deleted = gone.flatMap(({ written, folded }) => [written, folded])
    expect(heldBy(bench.db.file, deleted)).toEqual([
      "Wq11x98Quokka Plumbob",
      "fz11y98zebra quartz",
      "Wq11x100Quokka Plumbob",
      "fz11y100zebra quartz"
    ])

    const fresh = await runFiveMinutesOn(bench)

    expect(backupsIn(bench)).toEqual([[fresh], [fresh]])
    expect(filesHoldingAny(bench, deleted)).toEqual([])
  })

  test("leaves no deleted decision in any file of either folder, though the file kept one whole", async () => {
    const bench = backingUp(openBench())
    // 24 of 40 messages deleted by their source in three batches, each with a decision read from it: drawn with this seed, the
    // file keeps one of their words whole.
    const seed = 28
    const topics = ["topic-a", "topic-b", "topic-c"]
    for (const id of topics) insert(bench.db, "entity", { id, type: "topic", label: `Question ${id}`, created_at: at(0) })
    const decisions = Array.from({ length: 40 }, (_, n) => {
      const words = { decided: `zq${seed}x${n}quokkaplumbob`, sent: `evt${seed}x${n}payloadword` }
      return { ...words, event: message(`m${n}`, { createdAt: at(1, n), text: `The cap is ${words.sent}.` }) }
    })
    decisions.forEach(({ decided, event }, n) => {
      const key = { subjectId: topics[n % topics.length] ?? "topic-a", predicate: "decision" }
      const object = { accountId: ACCOUNT, source: "slack", objectId: event.objectId }
      insertClaim(
        bench.db,
        said({ key, kind: "text", tier: 2, value: `value-${n}`, text: `The cap is ${decided} from now on.`, at: at(1, n), object })
      )
    })
    append(
      bench,
      decisions.map((decision) => decision.event)
    )
    for (const id of topics) recomputeKey(bench.db, { subjectId: id, predicate: "decision" }, at(2))
    const daily = await dailyBackup(bench)
    const every = decisions.flatMap(({ decided, sent }) => [decided, sent])
    expect(copiesOf(bench, daily).map((copy) => heldBy(copy, every).length)).toEqual([80, 80])
    await after(bench, 7_200_000)
    const gone = drawn(seededRandom(seed), decisions, 24)
    for (const batch of [gone.slice(0, 8), gone.slice(8, 16), gone.slice(16)]) {
      const deletedAt = new Date(bench.clock.now()).toISOString()
      append(
        bench,
        batch.map((decision) => removal("tombstone", decision.event, deletedAt))
      )
      await emptyLog(bench)
    }
    const deleted = gone.flatMap(({ decided, sent }) => [decided, sent])
    expect(heldBy(bench.db.file, deleted)).toEqual(["zq28x14quokkaplumbob"])

    const fresh = await runFiveMinutesOn(bench)

    expect(backupsIn(bench)).toEqual([[fresh], [fresh]])
    expect(filesHoldingAny(bench, deleted)).toEqual([])
  })

  test("leaves no note a reading for search wrote of a deleted document in any file of either folder", async () => {
    const bench = backingUp(openBench())
    // 20 of 40 documents deleted by their source in two batches, each read with a note no text of a document holds.
    const seed = 41
    const documents = Array.from({ length: 40 }, (_, n) => ({
      noted: `nq${seed}x${n}quokkanote`,
      event: document(`doc-${n}`, { title: `Plan ${n}`, text: `Plan ${n} of the launch.` })
    }))
    append(
      bench,
      documents.map(({ event }) => event)
    )
    await deriveQueued(bench)
    const chunks = bench.db.all<{ rowid: number; textHash: string; objectId: string }>(
      `SELECT c.rowid, c.text_hash AS textHash, o.object_id AS objectId FROM chunk c JOIN chunk_object o ON o.chunk_rowid = c.rowid`
    )
    for (const { noted, event } of documents) {
      const chunk = chunks.find(({ objectId }) => objectId === event.objectId)
      if (chunk === undefined) throw new Error(`no chunk was cut of ${event.objectId}`)
      const note = { place: 0, side: "says" as const, text: `The ${noted} is settled.`, textHash: `hash of ${noted}` }
      const reading = { chunkRowid: chunk.rowid, textHash: chunk.textHash, version: "find-1", model: "made-up-quoll-mini" }
      if (!writeReading(bench.db, { ...reading, outcome: "read", notes: [note], readAt: at(2) }, undefined)) {
        throw new Error(`the reading of ${event.objectId} was not stored`)
      }
    }
    const daily = await dailyBackup(bench)
    const every = documents.map(({ noted }) => noted)
    expect(copiesOf(bench, daily).map((copy) => heldBy(copy, every).length)).toEqual([40, 40])
    await after(bench, 7_200_000)
    const gone = drawn(seededRandom(seed), documents, 20)
    for (const batch of [gone.slice(0, 10), gone.slice(10)]) {
      const deletedAt = new Date(bench.clock.now()).toISOString()
      append(
        bench,
        batch.map(({ event }) => removal("tombstone", event, deletedAt))
      )
      await emptyLog(bench)
    }
    const deleted = gone.map(({ noted }) => noted)

    const fresh = await runFiveMinutesOn(bench)

    expect(backupsIn(bench)).toEqual([[fresh], [fresh]])
    expect(filesHoldingAny(bench, deleted)).toEqual([])
    expect(heldBy(bench.db.file, every)).toHaveLength(20)
  })
})
