import fs from "node:fs"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { derivationHandlers } from "../../src/ingest/derive"
import { disconnectAccount, disconnectHandlers } from "../../src/ingest/disconnect"
import { drain, runDue, type JobHandlers } from "../../src/ingest/jobs"
import { TRUNCATE_LOG_JOB, TRUNCATE_QUIET_MS, truncationHandlers } from "../../src/ingest/truncate"
import { backupDatabase, finishAnswer, insertAnswer, openDatabase, readAnswer } from "../../src/store"
import { ended, engineOver, said } from "../answer/support"
import { closing } from "../store/support"
import {
  ACCOUNT,
  append,
  at,
  comment,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  openBench,
  OTHER_ACCOUNT,
  queuedUnits,
  removal,
  search,
  storedChunks,
  storedEvents,
  type Bench
} from "./support"

// Several lines long: a text that fills more of a page than the row written in its place leaves more of itself behind.
const SECRET = [
  "The vault passphrase is xylophonequartzzebra, and nobody outside the team may know it.",
  "The spare badge code is plumbobwidgetquokka; it opens the server room until Friday.",
  "Ask Wren Okonkwo for the periwinklemongoose token if either of the two stops working."
].join("\n")
// Stretches of the text and of its words as the full-text index keeps them, which cuts the endings off some.
const TRACES = ["quartzzebr", "widgetquokk", "winklemongoos", "vault passphrase is", "spare badge code is"]
// The key people name the item by: a deletion takes it with the title and the text.
const ITEM_KEY = "QUOKKAVAULT-7"
// The name of an item that was never read, which only its connector's cursor kept.
const UNREAD_NAME = "kelpwort ledger.md"
const DOOMED = message("m-secret", { text: SECRET, createdAt: at(30) })
// The secret as an item of a tracker, and a comment on it: the comment's chunk is titled after the item, whose title opens the secret.
const ITEM = issue("i-secret", { key: ITEM_KEY, title: "The vault passphrase is xylophonequartzzebra", text: SECRET })
const NOTE = comment("c-note", { parentId: "i-secret" })
// Three long replies to the secret: their thread is cut into three chunks, each titled with the words the secret opens with.
const REPLIES = [1, 2, 3].map((n) =>
  message(`m-reply-${n}`, { text: Array.from({ length: 150 }, () => `reply${n}`).join(" "), createdAt: at(30 + n), parentId: "m-secret" })
)

/** Twelve other messages, three to a quarter of an hour, so that the store holds more than what is deleted. */
function others(): SourceEvent[] {
  return Array.from({ length: 12 }, (_, n) =>
    message(`m-other-${n}`, { text: `Made-up note ${n}: the heron count stood at ${n * 7} on that day.`, createdAt: at(60 + n * 5) })
  )
}

/** Which traces of the deleted text some bytes hold, and of the deleted item's key. */
function tracesIn(bytes: Uint8Array): string[] {
  return [...TRACES, ITEM_KEY].filter((trace) => Buffer.from(bytes).includes(trace))
}

/** Which traces the database file holds once everything written has reached it. */
function tracesOnDisk({ db }: Bench): string[] {
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
  return tracesIn(fs.readFileSync(db.file))
}

/** The files of the database's folder that hold a trace of the deleted text, each with the traces it holds, as they are now. */
function tracesInFolder({ db }: Bench): Record<string, string[]> {
  const folder = path.dirname(db.file)
  const held = fs.readdirSync(folder).map((name) => [name, tracesIn(fs.readFileSync(path.join(folder, name)))] as const)
  return Object.fromEntries(held.filter(([, traces]) => traces.length > 0))
}

/** The files of the database's folder that hold the text, as they are now. */
function filesHolding({ db }: Bench, text: string): string[] {
  const folder = path.dirname(db.file)
  return fs.readdirSync(folder).filter((name) => fs.readFileSync(path.join(folder, name)).includes(text))
}

/** What a core's background work runs for a bench: the derivations, the removals of accounts and the emptying of the log. */
function background(bench: Bench): JobHandlers {
  return { ...derivationHandlers(bench), ...disconnectHandlers(bench), ...truncationHandlers(bench) }
}

/** Which traces the full-text index holds in the rows it keeps for itself. */
function tracesInIndex({ db }: Bench): string[] {
  return db.all<{ block: Uint8Array }>("SELECT block FROM chunk_fts_data").flatMap((row) => tracesIn(row.block))
}

describe("what a deletion leaves on disk", () => {
  test("a deleted message leaves nothing of its text in the database file or in the full-text index's own rows", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const before = { found: search(bench.db, "xylophonequartzzebra").length, onDisk: tracesOnDisk(bench), inIndex: tracesInIndex(bench) }

    append(bench, [removal("tombstone", DOOMED, at(31))])

    expect(before).toMatchObject({ found: 1, onDisk: TRACES })
    expect(before.inIndex).toEqual(expect.arrayContaining(TRACES.slice(0, 3)))
    expect(search(bench.db, "xylophonequartzzebra")).toEqual([])
    expect(tracesInIndex(bench)).toEqual([])
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("a message deleted in a later session, by a connection opened anew, leaves nothing of its text in the file either", async () => {
    const first = openBench()
    append(first, [...others(), DOOMED])
    await deriveQueued(first)
    first.db.close()
    const later = { ...first, db: closing(openDatabase({ file: first.db.file, vecExtensionPath: null, logger: first.logger })) }

    append(later, [removal("tombstone", DOOMED, at(31))])

    expect(tracesInIndex(later)).toEqual([])
    expect(tracesOnDisk(later)).toEqual([])
  })

  test("closing the store is enough for the file to hold nothing of a deleted text, and leaves no write-ahead log beside it", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    // The text reaches the file itself, so that the deletion has the file to overwrite and not only the write-ahead log.
    const before = tracesOnDisk(bench)
    append(bench, [removal("tombstone", DOOMED, at(31))])

    bench.db.close()

    expect(before).toEqual(TRACES)
    expect(tracesIn(fs.readFileSync(bench.db.file))).toEqual([])
    expect(fs.existsSync(`${bench.db.file}-wal`)).toBe(false)
  })

  test("while the store is open its database file holds a deleted text that had reached it until the next checkpoint", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const reached = tracesOnDisk(bench)
    append(bench, [removal("tombstone", DOOMED, at(31))])

    // The deletion has overwritten the text in the write-ahead log only: the file is as it was until the log is copied into it.
    const untilThen = tracesIn(fs.readFileSync(bench.db.file))
    bench.db.exec("PRAGMA wal_checkpoint(PASSIVE)")

    expect(reached).toEqual(TRACES)
    expect(untilThen).toEqual(TRACES)
    expect(tracesIn(fs.readFileSync(bench.db.file))).toEqual([])
  })

  test("while the store is open its write-ahead log holds a deleted text through a checkpoint, until later writes overwrite it", async () => {
    const bench = openBench()
    const inLog = (): string[] => tracesIn(fs.readFileSync(`${bench.db.file}-wal`))
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    append(bench, [removal("tombstone", DOOMED, at(31))])
    const afterTheDeletion = inLog()

    // A checkpoint copies the log into the database file, and leaves the log's own bytes as they are.
    bench.db.exec("PRAGMA wal_checkpoint(RESTART)")
    const afterACheckpoint = { log: inLog(), file: tracesIn(fs.readFileSync(bench.db.file)) }
    // What is written next starts the log again from its beginning, and so comes to overwrite what the log held.
    let batches = 0
    while (inLog().length > 0 && batches < 100) {
      const later = Array.from({ length: 5 }, (_, n) =>
        message(`m-later-${batches}-${n}`, {
          text: `Made-up note: ${"the plover count ".repeat(40)}`,
          createdAt: at(200 + batches * 20 + n)
        })
      )
      append(bench, later)
      await deriveQueued(bench)
      batches += 1
    }

    expect(afterTheDeletion).toEqual(TRACES)
    expect(afterACheckpoint).toEqual({ log: TRACES, file: [] })
    expect(batches).toBeGreaterThan(0)
    expect(inLog()).toEqual([])
  })

  test("a copy of the database taken after the deletion holds nothing of the text either", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    append(bench, [removal("tombstone", DOOMED, at(31))])

    const copy = backupDatabase(bench.db, {
      dir: path.join(path.dirname(bench.db.file), "copies"),
      clock: bench.clock,
      logger: bench.logger
    })

    expect(tracesIn(fs.readFileSync(copy))).toEqual([])
  })

  test("an edit that takes a text out of a document takes it out of the index's own rows too", async () => {
    const bench = openBench()
    append(bench, [...others(), document("doc-1", { text: `# Access\n\n${SECRET}\n` })])
    await deriveQueued(bench)

    append(bench, [document("doc-1", { text: "# Access\n\nAsk the team lead.\n" }, { occurredAt: at(31) })])
    await deriveQueued(bench)

    expect(search(bench.db, "xylophonequartzzebra")).toEqual([])
    expect(tracesInIndex(bench)).toEqual([])
  })

  test("a removed account leaves nothing of what was read through it in the database file", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED, document("doc-1", { text: `# Access\n\n${SECRET}\n` })], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, disconnectHandlers(bench))

    expect(taken).toMatchObject({ failed: 0 })
    expect(bench.db.all("SELECT id FROM source_account")).toEqual([{ id: ACCOUNT }])
    expect(tracesInIndex(bench)).toEqual([])
    expect(tracesOnDisk(bench)).toEqual([])
    expect(search(bench.db, "heron")).toHaveLength(4)
  })
})

// The background work runs here as a core's does: the jobs that are due at the moment the clock shows, the oldest first.
describe("what an erasure leaves in the files of the database once its log is emptied", () => {
  // The emptying is run alone, as a core takes it before a backlog of cuts. A deletion takes every chunk that names its object
  // as it is stored, so the cuts that are still owed have nothing left to erase.
  test.each([
    ["a deleted message", [DOOMED], DOOMED, 1, [`window:C-launch:${at(30)}`]],
    ["a deleted item", [ITEM], ITEM, 1, ["object:i-secret"]],
    ["a deleted item, whose key and title a comment's chunk is titled after,", [ITEM, NOTE], ITEM, 2, ["object:c-note", "object:i-secret"]],
    ["a deleted message, whose words open the title of every chunk of its thread,", [DOOMED, ...REPLIES], DOOMED, 3, ["thread:m-secret"]]
  ])(
    "%s is in no file of the database's folder two seconds after the deletion, and in its log until then, with no unit cut again since",
    async (_what, stored, deleted, chunks, units) => {
      const bench = openBench()
      append(bench, [...others(), ...stored])
      await deriveQueued(bench)
      const holding = storedChunks(bench.db).filter((chunk) => tracesIn(Buffer.from(`${chunk.title}\n${chunk.text}`)).length > 0)

      append(bench, [removal("tombstone", deleted, at(31))])
      bench.clock.advance(1_999)
      const early = { ran: await drain(bench, truncationHandlers(bench)), files: Object.keys(tracesInFolder(bench)) }
      bench.clock.advance(1)
      const emptied = await drain(bench, truncationHandlers(bench))
      // An item's removal also asks for its own record to be read again, by a job this bench does not run.
      const jobs = (): unknown[] => bench.db.all("SELECT kind FROM job WHERE kind <> 'facts'")
      const then = { files: tracesInFolder(bench), jobs: jobs(), uncut: queuedUnits(bench.db) }
      const cut = await drain(bench, background(bench))

      expect(holding).toHaveLength(chunks)
      expect(early.ran).toEqual({ done: 0, failed: 0 })
      expect(early.files).toContain("kuroko.db-wal")
      expect(emptied).toEqual({ done: 1, failed: 0 })
      // The one emptying is all it takes: every cut the deletion asked for is still in the queue, and nothing else is.
      expect(then.files).toEqual({})
      expect(then.jobs).toEqual(units.map(() => ({ kind: "derive" })))
      expect(then.uncut.map((job) => job.unitKey)).toEqual(units)
      expect(fs.readdirSync(path.dirname(bench.db.file)).sort()).toEqual(["kuroko.db", "kuroko.db-shm", "kuroko.db-wal"])
      // The cuts that follow find nothing to take away, leave nothing in a file anew, and have the log emptied no second time.
      expect(cut).toEqual({ done: units.length, failed: 0 })
      expect(tracesInFolder(bench)).toEqual({})
      expect(jobs()).toEqual([])
      expect(search(bench.db, "heron")).toHaveLength(4)
    }
  )

  test("a removed account is in no file of the database's folder two seconds after its last step", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED, document("doc-1", { text: `# Access\n\n${SECRET}\n` })], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, background(bench))
    const early = Object.keys(tracesInFolder(bench))
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const emptied = await drain(bench, background(bench))

    expect(taken).toMatchObject({ failed: 0 })
    expect(bench.db.all("SELECT id FROM source_account")).toEqual([{ id: ACCOUNT }])
    expect(early).toContain("kuroko.db-wal")
    expect(emptied).toEqual({ done: 1, failed: 0 })
    expect(tracesInFolder(bench)).toEqual({})
  })

  test("a message deleted while an earlier emptying was due and had not run is in no file once that emptying runs, its unit still to be cut again", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    append(bench, [removal("tombstone", message("m-other-0"), at(120))])
    await drain(bench, background(bench))
    // Three seconds on, the emptying is a second overdue: the background work was busy. Then the message is deleted.
    bench.clock.advance(3_000)
    append(bench, [removal("tombstone", DOOMED, at(121))])
    const stored = Object.keys(tracesInFolder(bench))

    // The older job is taken first: the log is emptied before the message's unit is cut again. Its chunk went with the deletion.
    const first = await runDue(bench, background(bench), { limit: 1 })
    const emptied = { files: tracesInFolder(bench), uncut: queuedUnits(bench.db).map((job) => job.unitKey) }
    const rest = await drain(bench, background(bench))

    expect(stored).toContain("kuroko.db-wal")
    expect(first).toEqual({ done: 1, failed: 0 })
    expect(emptied).toEqual({ files: {}, uncut: [`window:C-launch:${at(30)}`] })
    // The cut that follows finds nothing to take away, and leaves nothing in a file anew.
    expect(rest).toEqual({ done: 1, failed: 0 })
    expect(tracesInFolder(bench)).toEqual({})
  })

  test("an item deleted before it was ever read is in no file once the log is emptied, two seconds after the deletion", async () => {
    const bench = openBench()
    const unread = document("doc-unread")
    const failed = { source: unread.source, kind: unread.kind, objectId: unread.objectId, reason: "binary" }
    // A connector can keep the name of an item it could not read in its cursor, as a folder's manifest keeps a file's path.
    append(bench, others(), { cursor: { kept: { [UNREAD_NAME]: unread.objectId } }, failures: [failed] })

    append(bench, [removal("tombstone", unread, at(31))], { cursor: { kept: {} } })
    const stored = filesHolding(bench, UNREAD_NAME)
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const emptied = await drain(bench, truncationHandlers(bench))

    expect(stored).toEqual(["kuroko.db-wal"])
    expect(emptied).toEqual({ done: 1, failed: 0 })
    expect(filesHolding(bench, UNREAD_NAME)).toEqual([])
  })
})

describe("what a deletion leaves of the hash of a content", () => {
  const HASH = expect.stringMatching(/^[0-9a-f]{64}$/)

  /** The hash kept with each version of an object, in the order the versions were stored. */
  function hashesOf({ db }: Bench, objectId: string): string[] {
    return db
      .all<{ hash: string }>("SELECT content_hash AS hash FROM source_event WHERE object_id = ? ORDER BY seq", objectId)
      .map((row) => row.hash)
  }

  /** Which of the hashes the database file holds once everything written has reached it. */
  function hashesOnDisk({ db }: Bench, hashes: string[]): string[] {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)")
    const bytes = fs.readFileSync(db.file)
    return hashes.filter((hash) => bytes.includes(hash))
  }

  test("a deleted message keeps no hash of any version of what it said, in the log's rows or in the database file", async () => {
    const bench = openBench()
    const reworded = message("m-secret", { text: `${SECRET}\nNobody else holds a copy.`, createdAt: at(30) }, { occurredAt: at(31) })
    append(bench, [...others(), DOOMED, reworded])
    await deriveQueued(bench)
    const before = hashesOf(bench, "m-secret")
    const reached = hashesOnDisk(bench, before)

    append(bench, [removal("tombstone", DOOMED, at(32))])

    expect(before).toEqual([HASH, HASH])
    expect(reached).toEqual(before)
    // Its two versions and its removal: none holds content, so none holds a hash.
    expect(hashesOf(bench, "m-secret")).toEqual(["", "", ""])
    expect(hashesOnDisk(bench, before)).toEqual([])
    expect(hashesOf(bench, "m-other-0")).toEqual([HASH])
  })

  test("a version that turns up after the deletion is stored with no hash of what it says", () => {
    const bench = openBench()
    const late = message("m-secret", { text: `${SECRET}\nAn earlier wording nobody had read.`, createdAt: at(30) }, { occurredAt: at(31) })
    // The same content hashes alike wherever it is stored: another store says what the hash would have been.
    const elsewhere = openBench()
    append(elsewhere, [late])
    const hash = hashesOf(elsewhere, "m-secret")
    append(bench, [DOOMED])
    append(bench, [removal("tombstone", DOOMED, at(32))])

    append(bench, [late])

    expect(hash).toEqual([HASH])
    expect(hashesOf(bench, "m-secret")).toEqual(["", "", ""])
    expect(hashesOnDisk(bench, hash)).toEqual([])
  })

  test("an object that is deleted before it was ever read is stored with no hash, as every event that holds no content is", () => {
    const bench = openBench()

    append(bench, [removal("tombstone", DOOMED, at(31)), removal("absent", message("m-unseen"), at(31))])

    expect(hashesOf(bench, "m-secret")).toEqual([""])
    expect(hashesOf(bench, "m-unseen")).toEqual([""])
  })

  test("an object that is merely out of sight keeps its content, and so the hash of it", () => {
    const bench = openBench()
    append(bench, [DOOMED])

    append(bench, [removal("absent", DOOMED, at(31))])

    expect(hashesOf(bench, "m-secret")).toEqual([HASH, ""])
  })

  test("a removed account leaves no hash of what was read through it in the database file", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const before = hashesOf(bench, "m-secret")
    const reached = hashesOnDisk(bench, before)

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, disconnectHandlers(bench))

    expect(before).toEqual([HASH])
    expect(reached).toEqual(before)
    expect(taken).toMatchObject({ failed: 0 })
    expect(hashesOf(bench, "m-secret")).toEqual([])
    expect(hashesOnDisk(bench, before)).toEqual([])
  })
})

describe("what an answer copied from a text that is deleted", () => {
  const ANSWER = "Wren Okonkwo holds the periwinklemongoose token [E1]"

  // A line that cites a note of herons and says what only the secret says: none of its words is a name or a number to be held to the note.
  const BORROWED = "The spare badge code is plumbobwidgetquokka [E2]"

  function titleHolding(bench: Bench, words: string): string {
    return bench.db.get<{ title: string }>("SELECT title FROM chunk WHERE text LIKE ?", `%${words}%`)?.title ?? ""
  }

  /**
   * Asks a question that is answered with this reply from the chunk that holds the secret, then from the chunks that hold
   * these words, and returns the answer's id once it has ended.
   */
  async function answeredFromTheSecret(bench: Bench, reply = ANSWER, alsoSent: string[] = []): Promise<string> {
    const titles = ["periwinklemongoose", ...alsoSent].map((words) => titleHolding(bench, words))
    const { engine, runner, told } = engineOver(bench, titles)
    runner.reply(said(`${reply}\n`), ended())
    const id = engine.ask({ question: "Who holds the token?", trigger: "typed" })
    await told.end(id)
    return id
  }

  test("goes with the text: the answer stays as a record that it was asked, with nothing of what it said in the store or its file", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)
    const before = { text: readAnswer(bench.db, id)?.text, onDisk: tracesOnDisk(bench) }

    append(bench, [removal("tombstone", DOOMED, at(31))])

    expect(before).toEqual({ text: ANSWER, onDisk: TRACES })
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", question: "Who holds the token?", text: null })
    expect(readAnswer(bench.db, id)?.citations).toHaveLength(1)
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("is named by the batch that brought the deletion, and by no later batch that deletes the text again", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)

    const deleted = append(bench, [message("m-after", { text: "The heron census is kept." }), removal("tombstone", DOOMED, at(31))])
    const deletedAgain = append(bench, [removal("tombstone", DOOMED, at(32))])

    expect(deleted).toEqual({ inserted: 2, duplicates: 0, failures: 0, erasedAnswers: [id], changedSubjects: [] })
    expect(deletedAgain).toEqual({ inserted: 1, duplicates: 0, failures: 0, erasedAnswers: [], changedSubjects: [] })
  })

  test("is named by the step of the account's removal that took it, once that step is stored, and by no other step", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)
    const told: { answerIds: string[]; text: string | null | undefined }[] = []
    const onAnswersErased = (answerIds: string[]): void => void told.push({ answerIds, text: readAnswer(bench.db, id)?.text })

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, disconnectHandlers({ ...bench, onAnswersErased }))
    // No answer was cut from anything of the other account: its removal names none.
    disconnectAccount(bench, ACCOUNT)
    await drain(bench, disconnectHandlers({ ...bench, onAnswersErased }))

    expect(taken.done).toBeGreaterThan(1)
    expect(told).toEqual([{ answerIds: [id], text: null }])
  })

  test("is in no file of the database's folder once the log is emptied, two seconds after the deletion", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)

    append(bench, [removal("tombstone", DOOMED, at(31))])
    bench.clock.advance(TRUNCATE_QUIET_MS)
    const emptied = await drain(bench, truncationHandlers(bench))

    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    expect(emptied).toEqual({ done: 1, failed: 0 })
    // The unit the message was in is still to be cut again: nothing of what the answer said waits for that.
    expect(queuedUnits(bench.db).map((job) => job.unitKey)).toEqual([`window:C-launch:${at(30)}`])
    expect(tracesInFolder(bench)).toEqual({})
  })

  test("goes with a deletion that is older than the version it was cut from, which erases no version's content, and has the log emptied all the same", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)
    const before = readAnswer(bench.db, id)?.text

    // The source deleted the message and wrote it again, and tells of the deletion last.
    append(bench, [removal("tombstone", DOOMED, at(29))])
    const stored = { jobs: bench.db.all("SELECT kind FROM job ORDER BY kind"), found: search(bench.db, "xylophonequartzzebra") }
    await deriveQueued(bench)

    expect(before).toBe(ANSWER)
    expect(storedEvents(bench.db).filter((event) => event.payload !== null)).toHaveLength(13)
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    // The chunk that names the message goes too, and its unit is cut again at once, from the version that was written again.
    expect(stored).toEqual({ jobs: [{ kind: "derive" }, { kind: TRUNCATE_LOG_JOB }], found: [] })
    expect(search(bench.db, "xylophonequartzzebra")).toHaveLength(1)
  })

  test("goes with a reply in a thread too, though the answer's citation names the thread by the message it begins with", async () => {
    const bench = openBench()
    const reply = message("m-secret", { text: SECRET, createdAt: at(31), parentId: "m-root" })
    append(bench, [...others(), message("m-root", { text: "Who can open the server room?", createdAt: at(30) }), reply])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)
    const before = readAnswer(bench.db, id)

    append(bench, [removal("tombstone", reply, at(32))])

    expect(before).toMatchObject({ text: ANSWER, citations: [{ n: 1, objectId: "m-root" }] })
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("goes with the account the text was read through", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench)
    const before = readAnswer(bench.db, id)?.text

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, disconnectHandlers(bench))

    expect(before).toBe(ANSWER)
    expect(taken).toMatchObject({ failed: 0 })
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    expect(bench.db.all("SELECT * FROM answer_object")).toEqual([])
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("goes with the text though the line that copied it cites another excerpt: the model was sent both", async () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench, BORROWED, ["heron count stood at 0 "])
    const before = readAnswer(bench.db, id)

    append(bench, [removal("tombstone", DOOMED, at(31))])

    expect(before).toMatchObject({ state: "cited", text: BORROWED, citations: [{ n: 2, objectId: "m-other-0" }] })
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("goes with the account the text was read through though the line that copied it cites another account's excerpt", async () => {
    const bench = openBench()
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, others())
    append(bench, [DOOMED], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)
    const id = await answeredFromTheSecret(bench, BORROWED, ["heron count stood at 0 "])
    const before = readAnswer(bench.db, id)?.text

    disconnectAccount(bench, OTHER_ACCOUNT)
    const taken = await drain(bench, disconnectHandlers(bench))

    expect(before).toBe(BORROWED)
    expect(taken).toMatchObject({ failed: 0 })
    expect(readAnswer(bench.db, id)).toMatchObject({ state: "cited", text: null })
    expect(tracesOnDisk(bench)).toEqual([])
  })
})

describe("the steps of an answer's deeper search that read a text that is deleted", () => {
  const SAID = "Wren Okonkwo holds the periwinklemongoose token [E1]"
  // A search by words that only the secret holds, then a read around the excerpt of the message that holds it, by its title.
  const TRAIL = [
    { round: 1, tool: "search", say: "who holds the periwinklemongoose token", found: 1 },
    { round: 2, tool: "read", say: "#launch, 2026-10-10 09:30", found: 2 }
  ] as const

  /** Stores an answer whose deeper search read the secret, with this text or none, and returns its id. */
  function searchedTheSecret(bench: Bench, text: string | null): string {
    const id = "answer-searched"
    insertAnswer(bench.db, { id, meetingId: null, askedAt: at(40), trigger: "typed", question: "Who holds the token?", promptVersion: "p" })
    finishAnswer(bench.db, id, {
      state: text === null ? "not_recorded" : "cited",
      reason: text === null ? "model_said_so" : null,
      text,
      lines: null,
      checkVersion: null,
      timings: { retrievalMs: 1, firstTextMs: 1, firstLineMs: null, firstConfirmedMs: null, totalMs: 1 },
      citations: [],
      objects: [{ accountId: ACCOUNT, source: DOOMED.source, objectId: DOOMED.objectId }],
      trail: TRAIL
    })
    return id
  }

  function held({ db }: Bench, id: string): unknown {
    return db.get("SELECT text, trail_json FROM answer WHERE id = ?", id)
  }

  test("go with a deletion of the text, which names the answer though it held no line, and leave nothing of their words in the file", () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    const id = searchedTheSecret(bench, null)
    const before = held(bench, id)

    const deleted = append(bench, [removal("tombstone", DOOMED, at(31))])

    expect(before).toEqual({ text: null, trail_json: JSON.stringify(TRAIL) })
    expect(deleted.erasedAnswers).toEqual([id])
    expect(held(bench, id)).toEqual({ text: null, trail_json: null })
    expect(tracesOnDisk(bench)).toEqual([])
  })

  test("stay through an absence of the text, as what the answer said does, and the absence names no answer", () => {
    const bench = openBench()
    append(bench, [...others(), DOOMED])
    const id = searchedTheSecret(bench, SAID)

    const absent = append(bench, [removal("absent", DOOMED, at(31))])

    expect(absent.erasedAnswers).toEqual([])
    expect(held(bench, id)).toEqual({ text: SAID, trail_json: JSON.stringify(TRAIL) })
  })
})
