import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { disconnectAccount, disconnectHandlers } from "../../src/ingest/disconnect"
import { drain } from "../../src/ingest/jobs"
import { devHandlers } from "../../src/server/dev"
import { countAccountRows, listAccounts, listStreams, readAccount, readStream } from "../../src/store/index"
import type { ProviderName } from "../../src/models/types"
import { createTestPlatform } from "../../src/testing/index"
import { openVectorBench } from "../index/support"
import {
  ACCOUNT,
  at,
  issue,
  message,
  MINUTE,
  openBench,
  queuedUnits,
  rows,
  START,
  storedChunks,
  storedEvents,
  TurnCountingClock,
  type Bench
} from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { errorOf, greetedPeer, modelsOver, serveRpc, successOf } from "./support"

const NO_FOLDER = "dev.seed was given a path that is no folder"
const NO_STREAM = "the folder holds no stream to load: a stream is a file named <stream>.jsonl"

const NOTHING_AMISS = { rejected: 0, heldBack: 0 }
const EVERY_TABLE = ["source_account", "sync_stream", "sync_failure", "source_event", "object_head", "chunk", "job"] as const

const KICKOFF = message("m-kickoff", { text: "The rollout starts on Monday." })
const REPLY = message("m-reply", { text: "Monday works.", parentId: "m-kickoff" })
const ASIDE = message("m-aside", { text: "Lunch is at noon.", containerId: "C-random", containerName: "random" })
const TICKET = issue("issue-1")
const CHAT = [KICKOFF, REPLY, ASIDE]

/** A workspace folder of the test's own, under the name given: a file for each stream, a line for each event. */
function workspace(name: string, streams: Record<string, SourceEvent[]>): string {
  const folder = path.join(ownTempHome().home, name)
  fs.mkdirSync(folder)
  for (const [stream, events] of Object.entries(streams)) fs.writeFileSync(path.join(folder, `${stream}.jsonl`), lines(events))
  return folder
}

function lines(events: SourceEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("")
}

/** The development methods on a socket that serves them, over a bench's store; `wakes` counts the calls to the background work. */
async function seeding(bench: Bench = openBench(), keys: ProviderName[] = []) {
  const wakes: string[] = []
  const { models } = modelsOver(bench, keys)
  const handlers = devHandlers({ ...bench, models, files: createTestPlatform().files, wake: () => void wakes.push("wake") })
  const { socketPath, logger } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  return { bench, wakes, rpcLogger: logger, seed: (folder: string) => peer.request(1, "dev.seed", { path: folder }) }
}

/** A cursor of the fixture connector that stands after so many lines, whatever those lines are. */
function linesRead(count: number): unknown {
  return { line: count, hash: expect.stringMatching(/^[0-9a-f]{64}$/) }
}

/** The ids of the accounts in the store besides the one every bench starts with. */
function seededAccounts(bench: Bench): string[] {
  return listAccounts(bench.db)
    .map((account) => account.id)
    .filter((id) => id !== ACCOUNT)
}

describe("dev.seed", () => {
  test("loads a folder as an account named after it, and answers with what the account then holds", async () => {
    const folder = workspace("demo", { chat: CHAT, tracker: [TICKET] })
    const { bench, seed } = await seeding()

    expect(await seed(folder)).toEqual(successOf(1, { ...NOTHING_AMISS, accountId: "fixture-demo", streams: 2, events: 4, chunks: 3 }))

    expect(readAccount(bench.db, "fixture-demo")).toEqual({
      id: "fixture-demo",
      source: "fixture",
      label: "demo",
      config: { path: folder },
      status: "connected",
      createdAt: at(0)
    })
    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m-kickoff", "m-reply", "m-aside", "issue-1"])
  })

  test("reads every stream to its end and leaves each cursor there", async () => {
    const folder = workspace("demo", { chat: CHAT, tracker: [TICKET] })
    const { bench, seed } = await seeding()

    await seed(folder)

    const read = { windowEnd: at(0), lastOkAt: at(0), lastError: null, updatedAt: at(0) }
    expect(readStream(bench.db, { accountId: "fixture-demo", stream: "chat" })).toEqual({ cursor: linesRead(3), ...read })
    expect(readStream(bench.db, { accountId: "fixture-demo", stream: "tracker" })).toEqual({ cursor: linesRead(1), ...read })
  })

  test("answers once everything it loaded can be searched: no chunk waits for a quiet period, and no job is left", async () => {
    const folder = workspace("demo", { chat: CHAT, tracker: [TICKET] })
    const { bench, seed } = await seeding()

    await seed(folder)

    expect(storedChunks(bench.db).map((chunk) => chunk.title)).toEqual([
      "ENG-142 Rotate the signing keys",
      "#launch: The rollout starts on Monday.",
      "#random, 2026-10-10 09:00"
    ])
    expect(rows(bench.db, "job")).toEqual([])
    expect(bench.clock.monotonic()).toBe(0)
  })

  test("loaded again, is the same account: nothing is added, and no row of the log or of the chunks is touched", async () => {
    const folder = workspace("demo", { chat: CHAT, tracker: [TICKET] })
    const { bench, seed } = await seeding()
    const first = await seed(folder)
    const before = { events: rows(bench.db, "source_event"), heads: rows(bench.db, "object_head"), chunks: rows(bench.db, "chunk") }
    bench.clock.advance(MINUTE)

    expect(await seed(folder)).toEqual(first)

    expect({ events: rows(bench.db, "source_event"), heads: rows(bench.db, "object_head"), chunks: rows(bench.db, "chunk") }).toEqual(
      before
    )
    expect(seededAccounts(bench)).toEqual(["fixture-demo"])
  })

  test("loads what was added to a stream since, from where its cursor stood", async () => {
    const folder = workspace("demo", { chat: [KICKOFF] })
    const { bench, seed } = await seeding()
    await seed(folder)

    fs.appendFileSync(path.join(folder, "chat.jsonl"), lines([REPLY, ASIDE]))
    fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([TICKET]))

    expect(await seed(folder)).toEqual(successOf(1, { ...NOTHING_AMISS, accountId: "fixture-demo", streams: 2, events: 4, chunks: 3 }))
    expect(readStream(bench.db, { accountId: "fixture-demo", stream: "chat" })?.cursor).toEqual(linesRead(3))
  })

  test("loads only what has happened by now and says how much it held back, and loads the rest once its time has come", async () => {
    const later = [message("m-later", { text: "It went well.", createdAt: at(30) }), message("m-last", { createdAt: at(31) })]
    const folder = workspace("demo", { chat: [KICKOFF, ...later], tracker: [TICKET] })
    const { bench, seed } = await seeding()

    expect(await seed(folder)).toMatchObject({ result: { events: 2, heldBack: 2 } })
    bench.clock.advance(30 * MINUTE)
    expect(await seed(folder)).toMatchObject({ result: { events: 3, heldBack: 1 } })
    bench.clock.advance(MINUTE)

    expect(await seed(folder)).toMatchObject({ result: { events: 4, heldBack: 0 } })
  })

  test("counts as held back what follows a stream's first event dated after now, whenever that itself is dated", async () => {
    const later = message("m-later", { text: "It went well.", createdAt: at(30) })
    const folder = workspace("demo", { chat: [KICKOFF, later, REPLY, ASIDE] })
    const { seed } = await seeding()

    expect(await seed(folder)).toMatchObject({ result: { events: 1, heldBack: 3 } })
  })

  test("gives way after every batch it reads to count what it held back, so that a long file keeps no other call waiting", async () => {
    const turnsOf = async (name: string, heldBack: number): Promise<number> => {
      const later = Array.from({ length: heldBack }, (_, n) => message(`m-later-${n}`, { createdAt: at(30, n) }))
      const clock = new TurnCountingClock(START)
      const { seed } = await seeding(openBench(clock))
      expect(await seed(workspace(name, { chat: [KICKOFF, ...later] }))).toMatchObject({ result: { events: 1, heldBack } })
      return clock.turns
    }

    // Fifty events are a batch: the longer file holds nine batches more, and each of them is one turn more.
    expect((await turnsOf("long", 500)) - (await turnsOf("short", 50))).toBe(9)
  })

  test("says how many items of what it has read are not events, on every load until they are put right, and loads the rest", async () => {
    const folder = workspace("demo", {})
    const [chat, tracker] = [path.join(folder, "chat.jsonl"), path.join(folder, "tracker.jsonl")]
    const wrong = { ...REPLY, reactions: 3 }
    fs.writeFileSync(chat, `${lines([KICKOFF])}not an event\n${JSON.stringify(wrong)}\n${lines([ASIDE])}`)
    fs.writeFileSync(tracker, `${lines([TICKET])}nor is this\n`)
    const { seed } = await seeding()

    const first = await seed(folder)
    const again = await seed(folder)
    fs.appendFileSync(chat, "nor this\n")
    const withOneMore = await seed(folder)
    fs.writeFileSync(chat, lines(CHAT))
    const withTheChatPutRight = await seed(folder)
    fs.writeFileSync(tracker, lines([TICKET]))

    expect(first).toEqual(successOf(1, { accountId: "fixture-demo", streams: 2, events: 3, chunks: 3, rejected: 3, heldBack: 0 }))
    // Nothing was put right in between: the folder holds the same three lines that are not events, and the load says so again.
    expect(again).toEqual(first)
    expect(withOneMore).toMatchObject({ result: { events: 3, rejected: 4 } })
    expect(withTheChatPutRight).toMatchObject({ result: { events: 4, rejected: 1 } })
    expect(await seed(folder)).toMatchObject({ result: { events: 4, rejected: 0 } })
  })

  test("counts an item once, however many of its lines are not events", async () => {
    const folder = workspace("demo", { tracker: [TICKET] })
    const wrong = [
      { ...REPLY, reactions: 3 },
      { ...REPLY, sourceVersion: at(5), reactions: 4 }
    ]
    fs.writeFileSync(path.join(folder, "chat.jsonl"), wrong.map((line) => `${JSON.stringify(line)}\n`).join(""))
    const { seed } = await seeding()

    expect(await seed(folder)).toMatchObject({ result: { events: 1, rejected: 1 } })
  })

  test("does not count a line it has not come to: one that follows an event dated after now is judged once that event is read", async () => {
    const folder = workspace("demo", { chat: [KICKOFF, message("m-later", { createdAt: at(30) })] })
    fs.appendFileSync(path.join(folder, "chat.jsonl"), "not an event\n")
    const { bench, seed } = await seeding()

    expect(await seed(folder)).toMatchObject({ result: { events: 1, rejected: 0, heldBack: 1 } })
    bench.clock.advance(30 * MINUTE)
    expect(await seed(folder)).toMatchObject({ result: { events: 2, rejected: 1, heldBack: 0 } })
    expect(await seed(folder)).toMatchObject({ result: { events: 2, rejected: 1, heldBack: 0 } })
  })

  test("loads a file that was put right in place: the next load reads it from its start, and no line stays counted as failed", async () => {
    const folder = workspace("demo", { chat: [] })
    const file = path.join(folder, "chat.jsonl")
    fs.writeFileSync(file, CHAT.map((event) => `${JSON.stringify({ ...event, reactions: 3 })}\n`).join(""))
    const { bench, seed } = await seeding()

    const spoilt = await seed(folder)
    const failing = countAccountRows(bench.db, "fixture-demo").failures
    fs.writeFileSync(file, lines(CHAT))

    expect(spoilt).toMatchObject({ result: { events: 0, chunks: 0, rejected: 3 } })
    expect(failing).toBe(3)
    expect(await seed(folder)).toMatchObject({ result: { events: 3, chunks: 2, rejected: 0 } })
    expect(countAccountRows(bench.db, "fixture-demo")).toEqual({ events: 3, chunks: 2, failures: 0 })
  })

  test("forgets the failure of a line that names no object once a load no longer finds the line there, and counts a line that moved once", async () => {
    const folder = workspace("demo", {})
    const file = path.join(folder, "chat.jsonl")
    fs.writeFileSync(file, `${lines([KICKOFF])}not an event\n${lines([REPLY])}`)
    const { bench, seed } = await seeding()
    const failing = (): unknown[] => bench.db.all("SELECT source, kind, object_id AS objectId FROM sync_failure ORDER BY object_id")

    const spoilt = await seed(folder)
    const atFirst = failing()
    fs.writeFileSync(file, `${lines([KICKOFF, REPLY])}not an event\n`)
    const moved = await seed(folder)
    const onceMoved = failing()
    fs.writeFileSync(file, lines([KICKOFF, REPLY]))

    expect([spoilt, moved]).toMatchObject([{ result: { events: 2, rejected: 1 } }, { result: { events: 2, rejected: 1 } }])
    // A line that says nothing of its object is named by where it stands.
    expect(atFirst).toEqual([{ source: "fixture", kind: "unknown", objectId: "2" }])
    expect(onceMoved).toEqual([{ source: "fixture", kind: "unknown", objectId: "3" }])
    expect(await seed(folder)).toMatchObject({ result: { events: 2, rejected: 0 } })
    expect(failing()).toEqual([])
  })

  test("forgets the failure of a line that named its object under a kind no event has, once the line is put right", async () => {
    const folder = workspace("demo", { chat: [KICKOFF] })
    const file = path.join(folder, "chat.jsonl")
    fs.appendFileSync(file, `${JSON.stringify({ ...REPLY, kind: "mesage" })}\n`)
    const { bench, seed } = await seeding()

    const spoilt = await seed(folder)
    const failing = bench.db.all("SELECT source, kind, object_id AS objectId FROM sync_failure")
    fs.writeFileSync(file, lines([KICKOFF, REPLY]))

    expect(spoilt).toMatchObject({ result: { events: 1, rejected: 1 } })
    expect(failing).toEqual([{ source: "slack", kind: "mesage", objectId: "m-reply" }])
    expect(await seed(folder)).toMatchObject({ result: { events: 2, rejected: 0 } })
    expect(countAccountRows(bench.db, "fixture-demo")).toMatchObject({ events: 2, failures: 0 })
  })

  test("keeps the failures a load still finds in a stream, each with what was counted of it, and those of the streams it did not touch", async () => {
    const folder = workspace("demo", { chat: [KICKOFF] })
    const [chat, tracker] = [path.join(folder, "chat.jsonl"), path.join(folder, "tracker.jsonl")]
    fs.appendFileSync(chat, `not an event\n${JSON.stringify({ ...ASIDE, reactions: 3 })}\n`)
    fs.writeFileSync(tracker, `nor is this\n${lines([TICKET])}`)
    const { bench, seed } = await seeding()
    await seed(folder)
    const before = rows(bench.db, "sync_failure")
    bench.clock.advance(MINUTE)

    fs.appendFileSync(chat, lines([REPLY]))
    const grown = await seed(folder)
    const afterItGrew = rows(bench.db, "sync_failure")
    // The line that names no object goes: the file is read again from its start, and the line that stays is counted once more.
    fs.writeFileSync(chat, `${lines([KICKOFF])}${JSON.stringify({ ...ASIDE, reactions: 3 })}\n${lines([REPLY])}`)

    expect(before).toHaveLength(3)
    expect(grown).toMatchObject({ result: { events: 3, rejected: 3 } })
    expect(afterItGrew).toEqual(before)
    expect(await seed(folder)).toMatchObject({ result: { events: 3, rejected: 2 } })
    expect(
      bench.db.all(
        "SELECT stream, kind, object_id AS objectId, attempts, first_at AS firstAt, last_at AS lastAt FROM sync_failure ORDER BY stream"
      )
    ).toEqual([
      { stream: "chat", kind: "message", objectId: "m-aside", attempts: 2, firstAt: at(0), lastAt: at(1) },
      { stream: "tracker", kind: "unknown", objectId: "1", attempts: 1, firstAt: at(0), lastAt: at(0) }
    ])
  })

  test("forgets the failures of a stream whose file is gone from the folder, keeps its events, and reads the file afresh if it comes back", async () => {
    const folder = workspace("demo", { chat: [KICKOFF] })
    const notes = path.join(folder, "notes.jsonl")
    const spoilt = `${lines([ASIDE])}not an event\n${JSON.stringify({ ...REPLY, reactions: 3 })}\n`
    fs.writeFileSync(notes, spoilt)
    const { bench, seed } = await seeding()
    const held = (): unknown => countAccountRows(bench.db, "fixture-demo")

    const withIt = [await seed(folder), held()]
    fs.rmSync(notes)
    const withoutIt = [await seed(folder), held()]
    const again = [await seed(folder), held()]
    fs.writeFileSync(notes, spoilt)

    expect(withIt).toMatchObject([{ result: { streams: 2, events: 2, rejected: 2 } }, { events: 2, failures: 2 }])
    // The stream is read no more, so no load would ever end what was recorded against it; what it brought stays.
    expect(withoutIt).toMatchObject([{ result: { streams: 1, events: 2, rejected: 0 } }, { events: 2, failures: 0 }])
    expect(again).toEqual(withoutIt)
    expect(listStreams(bench.db, "fixture-demo").map((stream) => stream.stream)).toEqual(["chat", "notes"])
    // The file is back as it was: its lines are read again from the first, and counted as failing again.
    expect([await seed(folder), held()]).toMatchObject([{ result: { streams: 2, events: 2, rejected: 2 } }, { events: 2, failures: 2 }])
  })

  test("loads the events a file gained anywhere, not only at its end", async () => {
    const folder = workspace("demo", { chat: [KICKOFF, ASIDE] })
    const { bench, seed } = await seeding()
    await seed(folder)

    fs.writeFileSync(path.join(folder, "chat.jsonl"), lines([KICKOFF, REPLY, ASIDE]))

    expect(await seed(folder)).toMatchObject({ result: { events: 3, rejected: 0 } })
    expect(storedEvents(bench.db).map((event) => event.objectId)).toEqual(["m-kickoff", "m-aside", "m-reply"])
  })

  test("leaves hidden files out of the load, also a link an editor left behind that leads nowhere", async () => {
    const folder = workspace("demo", { chat: CHAT })
    fs.writeFileSync(path.join(folder, ".tracker.jsonl"), lines([TICKET]))
    fs.symlinkSync("robin@host.example.4242:1790000000", path.join(folder, ".#chat.jsonl"))
    const { bench, seed } = await seeding()

    expect(await seed(folder)).toMatchObject({ result: { streams: 1, events: 3, rejected: 0 } })
    expect(listStreams(bench.db, "fixture-demo").map((stream) => stream.stream)).toEqual(["chat"])
  })

  test("takes the same folder however its path is written", async () => {
    const folder = workspace("demo", { chat: CHAT })
    const { bench, seed } = await seeding()
    const first = await seed(folder)

    expect(await seed(`${folder}/`)).toEqual(first)
    expect(await seed(path.join(folder, "..", "unused", "..", "demo"))).toEqual(first)
    expect(readAccount(bench.db, "fixture-demo")?.config).toEqual({ path: folder })
  })

  test("takes the same folder when it is reached through a link, and under the link's own name", async () => {
    const folder = workspace("demo", { chat: CHAT })
    const elsewhere = ownTempHome().home
    fs.symlinkSync(path.dirname(folder), path.join(elsewhere, "way-in"))
    fs.symlinkSync(folder, path.join(elsewhere, "another-name"))
    const { bench, seed } = await seeding()
    const first = await seed(folder)

    expect(await seed(path.join(elsewhere, "way-in", "demo"))).toEqual(first)
    expect(await seed(path.join(elsewhere, "another-name"))).toEqual(first)
    expect(seededAccounts(bench)).toEqual(["fixture-demo"])
    expect(readAccount(bench.db, "fixture-demo")?.config).toEqual({ path: folder })
  })

  // On a volume that tells letter cases apart, the other spelling names another folder, or none.
  test.skipIf(!fs.existsSync(os.tmpdir().toUpperCase()))(
    "takes the same folder when its path is typed in other letter case, on a volume that does not tell the cases apart",
    async () => {
      const folder = workspace("demo", { chat: CHAT })
      const { bench, seed } = await seeding()
      const first = await seed(folder)

      expect(await seed(path.join(path.dirname(folder), "DEMO"))).toEqual(first)
      expect(seededAccounts(bench)).toEqual(["fixture-demo"])
    }
  )

  test("refuses, with nothing stored, a path where no folder is and a path to a file", async () => {
    const folder = workspace("demo", { chat: CHAT })
    const { bench, seed, wakes } = await seeding()

    expect(await seed(path.join(folder, "nowhere"))).toEqual(errorOf(1, "not_found", NO_FOLDER))
    expect(await seed(path.join(folder, "chat.jsonl"))).toEqual(errorOf(1, "not_found", NO_FOLDER))

    expect(seededAccounts(bench)).toEqual([])
    expect(wakes).toEqual([])
  })

  test("refuses, with nothing stored, a folder that holds no stream", async () => {
    const empty = workspace("empty", {})
    fs.writeFileSync(path.join(empty, "notes.txt"), "made-up")
    fs.writeFileSync(path.join(empty, "workspace.json"), "{}")
    const { bench, seed } = await seeding()

    expect(await seed(empty)).toEqual(errorOf(1, "not_found", NO_STREAM))

    expect(seededAccounts(bench)).toEqual([])
  })

  test("refuses another folder of the same name with conflict, and leaves the account of the first as it was", async () => {
    const first = workspace("demo", { chat: [KICKOFF] })
    const second = workspace("demo", { chat: [KICKOFF, REPLY, ASIDE], tracker: [TICKET] })
    const { bench, seed } = await seeding()
    await seed(first)
    const before = rows(bench.db, "source_event")

    expect(await seed(second)).toEqual(errorOf(1, "conflict", "account fixture-demo already holds another folder of that name"))

    expect(readAccount(bench.db, "fixture-demo")?.config).toEqual({ path: first })
    expect(rows(bench.db, "source_event")).toEqual(before)
    expect(await seed(first)).toMatchObject({ result: { events: 1 } })
  })

  test("refuses to load a folder into an account that is being removed, with conflict, and loads it as a new account once that one is gone", async () => {
    const folder = workspace("demo", { chat: [KICKOFF] })
    const { bench, seed } = await seeding()
    await seed(folder)
    fs.appendFileSync(path.join(folder, "chat.jsonl"), lines([REPLY]))
    disconnectAccount(bench, "fixture-demo")
    const before = EVERY_TABLE.map((table) => rows(bench.db, table))
    bench.clock.advance(MINUTE)

    const refused = await seed(folder)
    const untouched = EVERY_TABLE.map((table) => rows(bench.db, table))
    await drain(bench, disconnectHandlers(bench))

    expect(refused).toEqual(errorOf(1, "conflict", "account fixture-demo is being removed: load the folder again once it is gone"))
    expect(untouched).toEqual(before)
    expect(seededAccounts(bench)).toEqual([])
    expect(await seed(folder)).toMatchObject({ result: { accountId: "fixture-demo", events: 2, chunks: 1 } })
    expect(readAccount(bench.db, "fixture-demo")).toMatchObject({ status: "connected", createdAt: at(1) })
  })

  test("gives folders of different names accounts of their own", async () => {
    const { bench, seed } = await seeding()

    await seed(workspace("demo", { chat: [KICKOFF] }))
    await seed(workspace("other", { chat: [KICKOFF, REPLY] }))

    expect(seededAccounts(bench).sort()).toEqual(["fixture-demo", "fixture-other"])
    expect(storedEvents(bench.db)).toHaveLength(3)
  })

  test("queues the chunks it cut for the embedding model in use, and for none while the core has no such model", async () => {
    const queued = (bench: Bench): number => bench.db.get<{ chunks: number }>("SELECT count(*) AS chunks FROM embed_queue")?.chunks ?? -1
    const withModel = await seeding(openVectorBench(), ["openai"])
    const withoutModel = await seeding(openVectorBench())

    await withModel.seed(workspace("demo", { chat: CHAT, tracker: [TICKET] }))
    await withoutModel.seed(workspace("demo", { chat: CHAT, tracker: [TICKET] }))

    expect(storedChunks(withModel.bench.db)).toHaveLength(3)
    expect([queued(withModel.bench), queued(withoutModel.bench)]).toEqual([3, 0])
  })

  test("wakes the background work once it is done", async () => {
    const { seed, wakes } = await seeding()

    await seed(workspace("demo", { chat: CHAT }))

    expect(wakes).toEqual(["wake"])
  })

  test("that fails at one stream keeps what it had loaded, and leaves what it had queued to the background work", async () => {
    const folder = workspace("demo", { chat: CHAT, tracker: [TICKET] })
    // A stream that cannot be read: its name is taken by a folder.
    fs.mkdirSync(path.join(folder, "zebra.jsonl"))
    const { bench, seed, wakes, rpcLogger } = await seeding()

    expect(await seed(folder)).toEqual(errorOf(1, "internal", "dev.seed failed inside the core"))

    expect(storedEvents(bench.db)).toHaveLength(4)
    expect(storedChunks(bench.db)).toEqual([])
    // The first message was alone in its channel's window until its reply made a thread of the two, so both units are due.
    expect(queuedUnits(bench.db).map((job) => [job.unitKey, job.status])).toEqual([
      ["object:issue-1", "pending"],
      ["thread:m-kickoff", "pending"],
      ["window:C-launch:2026-10-10T09:00:00.000Z", "pending"],
      ["window:C-random:2026-10-10T09:00:00.000Z", "pending"]
    ])
    expect(wakes).toEqual(["wake"])
    expect(readStream(bench.db, { accountId: "fixture-demo", stream: "zebra" })).toMatchObject({ lastOkAt: null, lastError: "EISDIR" })
    expect(rpcLogger.records.filter((record) => record.level === "error")).toMatchObject([
      { scope: "rpc", event: "handler_failed", fields: { method: "dev.seed", error: "Error", code: "EISDIR" } }
    ])
  })

  test("writes nothing of what it loads, nor the folder's path, to the log", async () => {
    const folder = workspace("okapi-folder", { chat: CHAT, tracker: [TICKET] })
    const { bench, seed, rpcLogger } = await seeding()

    await seed(folder)
    await seed(path.join(folder, "nowhere"))

    expect(bench.logger.records.map((record) => `${record.scope}/${record.event}`)).toEqual([
      "ingest/sync_finished",
      "ingest/sync_finished"
    ])
    for (const logger of [bench.logger, rpcLogger]) {
      logger.assertNoContent(["rollout", "Monday", "Lunch", "signing keys", "launch", path.dirname(folder), "nowhere"])
    }
  })

  test("writes neither the folder's path nor a stream's name to the log when a stream is a link that leads out of the folder", async () => {
    const folder = workspace("okapi-folder", { chat: CHAT })
    const elsewhere = path.join(ownTempHome().home, "numbat-diary.jsonl")
    fs.writeFileSync(elsewhere, lines([TICKET]))
    fs.symlinkSync(elsewhere, path.join(folder, "wombat-diary.jsonl"))
    const { bench, seed, rpcLogger } = await seeding()

    expect(await seed(folder)).toEqual(errorOf(1, "internal", "dev.seed failed inside the core"))

    expect(readStream(bench.db, { accountId: "fixture-okapi-folder", stream: "wombat-diary" })).toMatchObject({
      lastOkAt: null,
      lastError: "FileOutsideRootError"
    })
    expect(rpcLogger.records.filter((record) => record.level === "error")).toMatchObject([
      { scope: "rpc", event: "handler_failed", fields: { method: "dev.seed", error: "FileOutsideRootError" } }
    ])
    for (const logger of [bench.logger, rpcLogger]) {
      logger.assertNoContent([path.dirname(folder), "wombat-diary", "numbat-diary", "signing keys"])
    }
  })
})
