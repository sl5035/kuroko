import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import type { MethodParams } from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { buildEvidencePack, wrapExcerpts } from "../../src/answer/evidence"
import { CHECK_PROMPT } from "../../src/answer/prompts/check"
import type { SourceEvent } from "../../src/connectors/contract"
import { disconnectAccount, disconnectHandlers } from "../../src/ingest/disconnect"
import type { ExtractedStatement } from "../../src/ingest/extractPrompt"
import { verdictRequest } from "../../src/ingest/verdictPrompt"
import { drain } from "../../src/ingest/jobs"
import { entityIdOf } from "../../src/ledger/ids"
import { CATALOG } from "../../src/models/catalog"
import { createRanker } from "../../src/index/ranking"
import { devHandlers } from "../../src/server/dev"
import { chunksHolding } from "../../src/store/chunks"
import { countAccountRows, listAccounts, listStreams, readAccount, readStream, writeSetting } from "../../src/store/index"
import { ProviderError, type ProviderName } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { createTestPlatform, type ReplyStep } from "../../src/testing/index"
import { chunkTitled } from "../answer/support"
import { ownConnection, until } from "../component/support"
import { openVectorBench } from "../index/support"
import {
  ACCOUNT,
  append,
  at,
  connect,
  deriveQueued,
  document,
  issue,
  message,
  MINUTE,
  openBench,
  OTHER_ACCOUNT,
  queuedUnits,
  removal,
  rows,
  START,
  storedChunks,
  storedEvents,
  TurnCountingClock,
  type Bench
} from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, errorOf, greetedPeer, modelsOver, ownTestCore, requestOf, serveRpc, SMALL_WORKSPACE, successOf } from "./support"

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
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    extractionModel: () => null,
    verdictModel: () => null,
    wake: () => void wakes.push("wake")
  })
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

  test("counts among what it left out a line that is an event and that the log refused, on every load for as long as the file holds it, and keeps its failure until the line is put right", async () => {
    const other = issue("issue-2", { key: "ENG-143" })
    const folder = workspace("demo", { tracker: [TICKET, document("issue-1", {}, { source: "linear" }), other] })
    const { bench, seed } = await seeding()
    const failing = (): unknown[] => bench.db.all("SELECT stream, source, kind, object_id AS objectId, reason, attempts FROM sync_failure")
    const refused = [{ stream: "tracker", source: "linear", kind: "document", objectId: "issue-1", reason: "kind_changed", attempts: 1 }]

    const first = await seed(folder)
    const afterFirst = failing()
    const again = await seed(folder)
    const afterSecond = failing()
    // Put right: the document under an id of its own.
    fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([TICKET, document("doc-1", {}, { source: "linear" }), other]))

    expect(first).toMatchObject({ result: { events: 2, rejected: 1 } })
    expect(afterFirst).toEqual(refused)
    // The second load reads nothing new, and tells of the line again: its failure is neither forgotten nor counted once more.
    expect(again).toEqual(first)
    expect(afterSecond).toEqual(refused)
    expect(await seed(folder)).toMatchObject({ result: { events: 3, rejected: 0 } })
    expect(failing()).toEqual([])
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

const NO_ROOM = "dev.checkLine was given a pack with no room for every excerpt whole"
const CHUNK_TWICE = "dev.checkLine was given a pack that names one chunk twice"

// Five minutes after the kick-off, a reply in its thread replaces what it said.
const MOVED = message("m-moved", {
  text: "The rollout has moved to Thursday.",
  parentId: "m-kickoff",
  authorName: "Priya Raman",
  createdAt: at(5)
})
// A document in two sections, which are two chunks of one object.
const PLAN = document("doc-plan", { text: "# Goals\n\nWe launch in two steps.\n\n# Steps\n\nRotate the keys, then tell everyone.\n" })
const THREAD_TITLE = "#launch: The rollout starts on Monday."
const TICKET_TITLE = "ENG-142 Rotate the signing keys"
const STEPS_TITLE = "Launch plan › Steps"

const THREAD = { source: "slack", objectId: "m-moved" }
const ISSUE = { source: "linear", objectId: "issue-1" }
/** A line that cites the ticket, the second excerpt of a pack that opens with the thread. */
const ASSIGNED: MethodParams<"dev.checkLine"> = {
  question: "Who is rotating the signing keys?",
  line: { text: "Theo Brandt is assigned ENG-142.", cites: [2] },
  pack: [THREAD, ISSUE]
}
/** A reply that points at the ticket's line of fields, which names who it is assigned to. */
const SUPPORTED = '{"support":["E2.3"],"against":[],"verdict":"SUPPORTED"}'
const REFUSED = new ProviderError("openai", "bad_request")

/**
 * The development methods on a socket that serves them, over a store that holds the chunks of the thread, the ticket, the
 * plan and whatever else the test brings. `llm` is the stand-in for the model that checks, used while the core holds its key.
 */
async function checking(keys: ProviderName[] = ["openai"], more: SourceEvent[] = []) {
  const bench = openBench()
  append(bench, [KICKOFF, MOVED, TICKET, PLAN, ...more])
  await deriveQueued(bench)
  const { models, providers } = modelsOver(bench, keys)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    extractionModel: () => null,
    verdictModel: () => null,
    wake: () => {}
  })
  const { socketPath, logger } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  const check = (params: MethodParams<"dev.checkLine">): Promise<unknown> => peer.request(1, "dev.checkLine", params)
  return { bench, llm: providers.openai, rpcLogger: logger, check }
}

/** The record of what was read, oldest first. */
function reads(bench: Bench): unknown[] {
  return bench.db.all("SELECT at, actor, purpose_ref AS purposeRef, chunk_id AS chunkId FROM read_audit ORDER BY seq")
}

/** How each call the meter kept ended, oldest first: its outcome, and the code of what went wrong. */
function callsMetered(bench: Bench): unknown[] {
  return bench.db
    .all<{ outcome: string; errorCode: string | null }>("SELECT outcome, error_code AS errorCode FROM model_call ORDER BY rowid")
    .map(({ outcome, errorCode }) => [outcome, errorCode])
}

describe("dev.checkLine", () => {
  test("answers what the check of a line came to, with the ids of the chunks it packed in the pack's order", async () => {
    const { bench, llm, check } = await checking()
    // A reply arrives in pieces, and is read once it is whole.
    llm.checkReply(['{"support":["E2.3"],', '"against":[],"verdict":"SUPPORTED"}'])

    const answer = await check(ASSIGNED)

    const chunks = [chunkTitled(bench.db, THREAD_TITLE), chunkTitled(bench.db, TICKET_TITLE)]
    expect(answer).toEqual(successOf(1, { outcome: "settled", state: "confirmed", reason: "supported", chunks }))
    expect(llm.requests).toHaveLength(1)
  })

  test("has its check metered as one a developer asked for", async () => {
    const { bench, llm, check } = await checking()
    llm.checkReply([SUPPORTED])

    await check(ASSIGNED)

    expect(bench.db.all("SELECT role, budget FROM model_call")).toEqual([{ role: "classify", budget: "asked" }])
  })

  test("asks the model of the classify role, with the checker's instructions, every excerpt of the pack in segments, the line under its question, and the schema of a reply", async () => {
    const { bench, llm, check } = await checking()
    llm.checkReply([SUPPORTED])

    await check(ASSIGNED)

    const [request] = llm.requests
    expect(request).toMatchObject({ ...CATALOG.openai.roles.classify, system: CHECK_PROMPT.instructions, jsonSchema: CHECK_PROMPT.schema })
    // Another role starts with the same model, so what tells the role is the meter's record of the call.
    expect(bench.db.all("SELECT role, outcome FROM model_call")).toEqual([{ role: "classify", outcome: "ok" }])
    // The line cites the ticket alone, and the thread is sent with it: what replaced a line can stand in another excerpt.
    expect(request?.cachedContext?.split("\n")).toEqual([
      CHECK_PROMPT.notice,
      "<evidence>",
      "[E1] source: slack · title: #launch: The rollout starts on Monday. · date: 2026-10-10 · visibility: public",
      "[E1.1] Maya Okafor (2026-10-10 09:00): The rollout starts on Monday.",
      "[E1.2] Priya Raman (2026-10-10 09:05): The rollout has moved to Thursday.",
      "",
      "[E2] source: linear · title: ENG-142 Rotate the signing keys · date: 2026-10-10 · visibility: public",
      "[E2.1] Rotate the signing keys",
      "[E2.2] The keys expire at the end of the quarter.",
      "[E2.3] Status: In Progress · Assignee: Theo Brandt",
      "</evidence>"
    ])
    expect(request?.messages).toEqual([
      { role: "user", text: "Question: Who is rotating the signing keys?\nLine: Theo Brandt is assigned ENG-142.\nCites: E2" }
    ])
  })

  test("tells a line as withdrawn when the reply contradicts it from an excerpt it cites", async () => {
    const { llm, check } = await checking()
    llm.checkReply(['{"support":[],"against":["E2.3"],"verdict":"CONTRADICTED"}'])

    const answer = await check({ ...ASSIGNED, line: { text: "Theo Brandt has finished ENG-142.", cites: [2] } })

    expect(answer).toMatchObject({ result: { outcome: "settled", state: "withdrawn", reason: "contradicted" } })
  })

  test("holds a reply that calls a line replaced to when the store's events happened: only the later message of a thread replaces the earlier", async () => {
    const { llm, check } = await checking()
    const replaced = (stated: string, by: string): string => JSON.stringify({ support: [stated], against: [by], verdict: "SUPERSEDED" })
    const said = (text: string): MethodParams<"dev.checkLine"> => ({ ...ASSIGNED, line: { text, cites: [1] } })
    llm.checkReply([replaced("E1.1", "E1.2")]).checkReply([replaced("E1.2", "E1.1")])

    const earlier = await check(said("The rollout starts on Monday."))
    const later = await check(said("The rollout has moved to Thursday."))

    expect(earlier).toMatchObject({ result: { outcome: "settled", state: "withdrawn", reason: "superseded" } })
    expect(later).toMatchObject({ result: { outcome: "settled", state: "not_confirmed", reason: "unordered" } })
  })

  test("answers a line as dropped when it names someone the excerpt it cites does not, with the chunks' ids: no model is asked, and no read recorded", async () => {
    const { bench, llm, check } = await checking()

    // The thread names her. The line cites the ticket, which does not.
    const answer = await check({ ...ASSIGNED, line: { text: "Priya Raman is assigned ENG-142.", cites: [2] } })

    const chunks = [chunkTitled(bench.db, THREAD_TITLE), chunkTitled(bench.db, TICKET_TITLE)]
    expect(answer).toEqual(successOf(1, { outcome: "dropped", check: "name", chunks }))
    expect(llm.requests).toEqual([])
    expect(reads(bench)).toEqual([])
  })

  test.each<[string, ReplyStep[]]>([
    ["a reply that is no JSON", ["The ticket's third line supports it."]],
    [
      "a reply that ran into its limit of tokens, though what came of it reads as a whole verdict",
      [SUPPORTED, { end: { stop: "length" } }]
    ],
    ["a call that the provider refused", [{ fail: REFUSED }]]
  ])("leaves a line not confirmed, its check unavailable, after %s", async (_what, steps) => {
    const { llm, check } = await checking()
    llm.checkReply(steps)

    const answer = await check(ASSIGNED)

    expect(answer).toMatchObject({ result: { outcome: "settled", state: "not_confirmed", reason: "unavailable" } })
    // A request the provider refused as a bad one is not sent again, so no clock has to move.
    expect(llm.requests).toHaveLength(1)
  })

  test("puts a line to the checker once: a call that failed as a second try could have mended is not made again", async () => {
    const { bench, llm, check } = await checking()
    llm.checkReply([{ fail: new ProviderError("openai", "unavailable", 503) }]).checkReply([SUPPORTED])

    // No clock is moved: a second try would wait on it, and then be answered that the line is supported.
    const answer = await check(ASSIGNED)

    expect(answer).toMatchObject({ result: { outcome: "settled", state: "not_confirmed", reason: "unavailable" } })
    expect(llm.requests).toHaveLength(1)
    expect(callsMetered(bench)).toEqual([["error", "unavailable"]])
  })

  test("holds a check to its role's 2,500 ms and to its role's breaker: after three late checks, a line asked again at once is put to no model", async () => {
    const { bench, llm, check } = await checking()
    const endedJustBefore: number[] = []
    /** A check whose checker takes 2,500 ms: once the checker has been asked, the clock is moved 2,499 ms, and then 1. */
    const lateCheck = async (): Promise<unknown> => {
      const asked = new Promise<void>((resolve) => {
        llm.checkReply(() => {
          resolve()
          return [{ pauseMs: 2_500 }, SUPPORTED]
        })
      })
      const answer = check(ASSIGNED)
      await asked
      bench.clock.advance(2_499)
      await bench.clock.turn()
      endedJustBefore.push(callsMetered(bench).length)
      bench.clock.advance(1)
      return answer
    }

    const late = [await lateCheck(), await lateCheck(), await lateCheck()]
    // From here on the checker would confirm at once.
    llm.checkReplyAlways([SUPPORTED])
    const again = [await check(ASSIGNED), await check(ASSIGNED), await check(ASSIGNED)]

    const noVerdict = { result: { outcome: "settled", state: "not_confirmed", reason: "unavailable" } }
    expect(late).toMatchObject([noVerdict, noVerdict, noVerdict])
    // A millisecond before its limit, no call but those before it had ended.
    expect(endedJustBefore).toEqual([0, 1, 2])
    expect(again).toMatchObject([noVerdict, noVerdict, noVerdict])
    expect(llm.requests).toHaveLength(3)
    const cut = ["timeout", "overall"]
    const turnedAway = ["error", "breaker_open"]
    expect(callsMetered(bench)).toEqual([cut, cut, cut, turnedAway, turnedAway, turnedAway])
  })

  test("is refused with not_configured while the core holds no key for the role that checks", async () => {
    const { check } = await checking([])

    expect(await check(ASSIGNED)).toEqual(
      errorOf(1, "not_configured", "no model serves the role classify: none of the keys openai.apiKey, anthropic.apiKey is set", {
        details: { missing: ["openai.apiKey", "anthropic.apiKey"] }
      })
    )
  })

  test("is refused with not_found for an entry that names no chunk, which it tells by the entry's place in the pack", async () => {
    const { llm, check } = await checking()
    const withPack = (pack: MethodParams<"dev.checkLine">["pack"]): Promise<unknown> => check({ ...ASSIGNED, pack })

    const noSuchObject = await withPack([{ source: "slack", objectId: "m-nowhere" }, ISSUE])
    const underAnotherSource = await withPack([THREAD, { source: "slack", objectId: "issue-1" }])
    const noSuchTitle = await withPack([THREAD, ISSUE, { source: "gdrive", objectId: "doc-plan", title: "Launch plan › Risks" }])

    expect(noSuchObject).toEqual(errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 1 names no chunk"))
    expect(underAnotherSource).toEqual(errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 2 names no chunk"))
    expect(noSuchTitle).toEqual(errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 3 names no chunk"))
    expect(llm.requests).toEqual([])
  })

  test("is refused with conflict for a document of two sections named without a title, and answers once the title names one of them", async () => {
    const { bench, llm, check } = await checking()
    llm.checkReply(['{"support":["E1.2"],"against":[],"verdict":"SUPPORTED"}'])
    const asked = {
      question: "What comes before the announcement?",
      line: { text: "The keys are rotated before everyone is told.", cites: [1] }
    }

    const untitled = await check({ ...asked, pack: [{ source: "gdrive", objectId: "doc-plan" }] })
    const titled = await check({ ...asked, pack: [{ source: "gdrive", objectId: "doc-plan", title: STEPS_TITLE }] })

    expect(untitled).toEqual(errorOf(1, "conflict", "dev.checkLine was given a pack whose entry 1 names several chunks"))
    expect(titled).toEqual(
      successOf(1, { outcome: "settled", state: "confirmed", reason: "supported", chunks: [chunkTitled(bench.db, STEPS_TITLE)] })
    )
  })

  test("is refused with not_found for an entry whose title is not the whole title of a chunk, letter for letter: what opens the titles of both sections of a document, what ends one of them, and one of them in capitals each name no chunk", async () => {
    const { llm, check } = await checking()
    const titled = (title: string): Promise<unknown> =>
      check({ ...ASSIGNED, pack: [THREAD, ISSUE, { source: "gdrive", objectId: "doc-plan", title }] })
    const noChunk = errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 3 names no chunk")

    expect(await titled("Launch plan")).toEqual(noChunk)
    expect(await titled("Steps")).toEqual(noChunk)
    expect(await titled(STEPS_TITLE.toUpperCase())).toEqual(noChunk)
    expect(llm.requests).toEqual([])
  })

  test.each([
    ["a deletion", "tombstone"],
    ["a disappearance", "absent"]
  ] as const)(
    "is refused with not_found for an entry whose object is gone from its source by %s, which takes its chunk with it, and the same once the cuts have run: no model is asked, and no read recorded",
    async (_what, op) => {
      const { bench, llm, check } = await checking()
      llm.reply([SUPPORTED])
      // The removal takes the item's chunk with it, in the transaction that stores it.
      append(bench, [removal(op, TICKET, at(30))])
      const stillHeld = chunksHolding(bench.db, ISSUE).map((chunk) => chunk.title)

      const whileHeld = await check(ASSIGNED)
      await deriveQueued(bench)
      const onceGone = await check(ASSIGNED)

      const noChunk = errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 2 names no chunk")
      expect(stillHeld).toEqual([])
      expect(whileHeld).toEqual(noChunk)
      expect(chunksHolding(bench.db, ISSUE)).toEqual([])
      expect(onceGone).toEqual(noChunk)
      expect(llm.requests).toEqual([])
      expect(reads(bench)).toEqual([])
    }
  )

  test("is refused with not_found for an entry whose object has a newer version at its source than its chunk was cut from, and reads the chunk again once it is cut from that version: the line that the old one stated is then dropped for its name", async () => {
    const { bench, llm, check } = await checking()
    llm.reply([SUPPORTED])
    // The ticket goes to someone else. Until the background work has run, its chunk still names who it was assigned to.
    append(bench, [issue("issue-1", { fields: { status: "In Progress", assignee: "Priya Raman" } }, { occurredAt: at(30) })])
    const stillSays = chunksHolding(bench.db, ISSUE).map((chunk) => chunk.text)

    const whileOld = await check(ASSIGNED)
    await deriveQueued(bench)
    const onceCutAgain = await check(ASSIGNED)

    expect(stillSays).toEqual([expect.stringContaining("Assignee: Theo Brandt")])
    expect(whileOld).toEqual(errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 2 names no chunk"))
    expect(chunksHolding(bench.db, ISSUE).map((chunk) => chunk.text)).toEqual([expect.stringContaining("Assignee: Priya Raman")])
    expect(onceCutAgain).toMatchObject({ result: { outcome: "dropped", check: "name" } })
    expect(llm.requests).toEqual([])
    expect(reads(bench)).toEqual([])
  })

  test("is refused with not_found for a thread one message of which is deleted, though the entry names another of its messages and the line does not cite it: every excerpt of a pack is sent, so each is held to all of its objects as they are now", async () => {
    const { bench, llm, check } = await checking()
    llm.reply([SUPPORTED])
    append(bench, [removal("tombstone", KICKOFF, at(30))])
    const stillSays = chunksHolding(bench.db, THREAD).map((chunk) => chunk.text)

    // The pack names the thread by the reply that is still there, and the line cites the ticket alone.
    const answer = await check(ASSIGNED)

    // The deletion took every chunk that holds the first message's words, or is titled after it, at once.
    expect(stillSays).toEqual([])
    expect(answer).toEqual(errorOf(1, "not_found", "dev.checkLine was given a pack whose entry 1 names no chunk"))
    expect(llm.requests).toEqual([])
    expect(reads(bench)).toEqual([])
  })

  test("is refused with conflict for an object that two accounts hold, and is put to the checker over the other's chunk once one account's is deleted, which takes its own chunk with it", async () => {
    const { bench, llm, check } = await checking()
    llm.checkReply([SUPPORTED])
    connect(bench.db, OTHER_ACCOUNT)
    append(bench, [TICKET], { accountId: OTHER_ACCOUNT })
    await deriveQueued(bench)

    const heldByBoth = await check(ASSIGNED)
    // One account's ticket is deleted, and its chunk with it: the other account's is then the one the entry names.
    append(bench, [removal("tombstone", TICKET, at(30))])
    const stillHeld = chunksHolding(bench.db, ISSUE).map((chunk) => chunk.accountId)
    const withOneLeftOver = await check(ASSIGNED)

    const several = errorOf(1, "conflict", "dev.checkLine was given a pack whose entry 2 names several chunks")
    expect(heldByBoth).toEqual(several)
    expect(stillHeld).toEqual([OTHER_ACCOUNT])
    expect(withOneLeftOver).toMatchObject({ result: { outcome: "settled" } })
    expect(llm.requests).toHaveLength(1)
  })

  // An object's chunks are listed by account, OTHER_ACCOUNT's first: the copy the edit reaches is listed last, and then first.
  test.each<[string, string]>([
    ["last", ACCOUNT],
    ["first", OTHER_ACCOUNT]
  ])(
    "is refused with conflict for an object that two accounts hold, also while an edit at its source leaves the copy listed %s to be cut again, and once it is: a chunk left over does not make the other's the one the entry names",
    async (_listed, edited) => {
      const { bench, llm, check } = await checking()
      connect(bench.db, OTHER_ACCOUNT)
      append(bench, [TICKET], { accountId: OTHER_ACCOUNT })
      await deriveQueued(bench)
      const said = (): string[][] => chunksHolding(bench.db, ISSUE).map((chunk) => [chunk.accountId, chunk.text])
      // One account's ticket goes to someone else. An edit takes no chunk away: until the background work has run, that
      // account's chunk still names who had it.
      const reassigned = issue("issue-1", { fields: { status: "In Progress", assignee: "Priya Raman" } }, { occurredAt: at(30) })
      append(bench, [reassigned], { accountId: edited })
      const stillSays = said()

      const withOneLeftOver = await check(ASSIGNED)
      await deriveQueued(bench)
      const onceCutAgain = await check(ASSIGNED)

      const [theo, priya] = [expect.stringContaining("Assignee: Theo Brandt"), expect.stringContaining("Assignee: Priya Raman")]
      const several = errorOf(1, "conflict", "dev.checkLine was given a pack whose entry 2 names several chunks")
      expect(stillSays).toEqual([
        [OTHER_ACCOUNT, theo],
        [ACCOUNT, theo]
      ])
      expect(withOneLeftOver).toEqual(several)
      expect(said()).toEqual([OTHER_ACCOUNT, ACCOUNT].map((account) => [account, account === edited ? priya : theo]))
      expect(onceCutAgain).toEqual(several)
      expect(llm.requests).toEqual([])
      expect(reads(bench)).toEqual([])
    }
  )

  test("is refused with invalid_params for a pack whose two entries are two messages of one thread: sent twice, their chunk would be two excerpts with one text", async () => {
    const { llm, check } = await checking()

    const answer = await check({ ...ASSIGNED, pack: [{ source: "slack", objectId: "m-kickoff" }, THREAD] })

    expect(answer).toEqual(errorOf(1, "invalid_params", CHUNK_TWICE))
    expect(llm.requests).toEqual([])
  })

  test("is refused with invalid_params for a pack that has no room for every chunk whole, whether the last would be cut short or left out", async () => {
    const longRead = (n: number, text: string): SourceEvent => document(`doc-long-${n}`, { title: `Long read ${n}`, text })
    const inOneLine = [1, 2, 3, 4, 5, 6].map((n) => longRead(n, "okapi ".repeat(233)))
    const { bench, llm, check } = await checking(["openai"], [...inOneLine, longRead(7, "The okapi count is in.\n".repeat(60))])
    const packOf = (...numbers: number[]): MethodParams<"dev.checkLine">["pack"] =>
      numbers.map((n) => ({ source: "gdrive", objectId: `doc-long-${n}` }))
    const cuts = (pack: MethodParams<"dev.checkLine">["pack"]): boolean[] =>
      buildEvidencePack(pack.flatMap((entry) => chunksHolding(bench.db, entry))).excerpts.map((excerpt) => excerpt.cut)
    const withPack = (pack: MethodParams<"dev.checkLine">["pack"]): Promise<unknown> => check({ ...ASSIGNED, pack })

    // Five of the long reads fill the pack but for a few lines: the room is for a part of a sixth in lines, and for none of one in a single line.
    expect([cuts(packOf(1, 2, 3, 4, 5)), cuts(packOf(1, 2, 3, 4, 5, 7)), cuts(packOf(1, 2, 3, 4, 5, 6))]).toEqual([
      [false, false, false, false, false],
      [false, false, false, false, false, true],
      [false, false, false, false, false]
    ])
    // The five alone are packed: the line is then dropped for the ticket's number, which the long read it cites lacks.
    expect(await withPack(packOf(1, 2, 3, 4, 5))).toMatchObject({ result: { outcome: "dropped", check: "number" } })
    expect(await withPack(packOf(1, 2, 3, 4, 5, 7))).toEqual(errorOf(1, "invalid_params", NO_ROOM))
    expect(await withPack(packOf(1, 2, 3, 4, 5, 6))).toEqual(errorOf(1, "invalid_params", NO_ROOM))
    expect(llm.requests).toEqual([])
  })

  test("records the chunks it packed as read by dev.checkLine, for no answer, before the model is asked: they are on record when the call fails too", async () => {
    const { bench, llm, check } = await checking()
    const read = (title: string): unknown => ({
      at: at(0),
      actor: "dev.checkLine",
      purposeRef: null,
      chunkId: chunkTitled(bench.db, title)
    })
    const packed = [read(THREAD_TITLE), read(TICKET_TITLE)]
    let onRecordWhenAsked: unknown[] = []
    llm
      .checkReply(() => {
        onRecordWhenAsked = reads(bench)
        return [SUPPORTED]
      })
      .checkReply([{ fail: REFUSED }])

    await check(ASSIGNED)
    const afterOne = reads(bench)
    await check(ASSIGNED)

    expect(onRecordWhenAsked).toEqual(packed)
    expect(afterOne).toEqual(packed)
    expect(reads(bench)).toEqual([...packed, ...packed])
  })

  test("writes nothing of the question, the line or the excerpts to the log, whether the check is made, fails or is refused", async () => {
    const { bench, llm, rpcLogger, check } = await checking()
    llm.checkReply([SUPPORTED]).checkReply([{ fail: REFUSED }])

    await check(ASSIGNED)
    await check(ASSIGNED)
    await check({ ...ASSIGNED, pack: [THREAD, { source: "linear", objectId: "issue-nowhere" }] })

    for (const logger of [bench.logger, rpcLogger]) {
      logger.assertNoContent(["rotating", "signing keys", "Theo Brandt", "assigned", "ENG-142", "rollout", "Thursday", "quarter"])
      logger.assertNoContent(["m-moved", "issue-1", "issue-nowhere"])
    }
  })
})

// The small workspace's account, named after its folder.
const SAMPLE_ACCOUNT = "fixture-small"
// The fifth of the six messages of the thread on webhook retries, which decides the cap.
const DECIDING = { source: "slack", objectId: "message:C01/1793197800.000000" }
// The one message of its stretch of the channel, which says what state ENG-101 is in.
const STATUS_LINE = { source: "slack", objectId: "message:C01/1793700300.000000" }
const QUESTION = "How many times is a failed webhook retried?"
const DECIDED = "cap webhook retries at 3"

/** A statement as the model lists one: a decision on the question above, unless the fields say otherwise. */
function listed(fields: Partial<ExtractedStatement>): ExtractedStatement {
  return {
    line: 1,
    quote: "",
    basis: "What the line says.",
    speech_act: "decides",
    subject: "new",
    new_topic: QUESTION,
    predicate: "decision",
    value: DECIDED,
    person: "",
    date_phrase: "",
    date_iso: "",
    since_phrase: "",
    since_iso: "",
    replaces: "",
    ...fields
  }
}

// What the model lists of the thread: the decision, a proposal and a question, a quote its line does not hold, and a line it does not have.
const THREAD_REPLY = JSON.stringify({
  claims: [
    listed({ line: 5, quote: "Decision: cap webhook retries at 3" }),
    listed({ line: 4, quote: "I'd go lower", speech_act: "proposes", value: "cap webhook retries below 3" }),
    listed({ line: 2, quote: "What do the staging numbers say?", speech_act: "asks", value: "retry as staging says" }),
    listed({ line: 3, quote: "Attempts 4 and 5 always helped", speech_act: "states", value: "retry 5 times" }),
    listed({ line: 7, quote: "Decision: cap webhook retries at 3" })
  ]
})
const THREAD_READ = {
  outcome: "read",
  proposed: 5,
  passed: [{ line: 5, speechAct: "decides", subject: null, predicate: "decision", value: DECIDED }],
  stored: 1,
  dropped: { not_a_line: 1, quote: 1, speech_act: 2, subject: 0, owner: 0, due_date: 0, decision_words: 0, status: 0, duplicate: 0 }
}
// The words of the sample workspace's thread and status line, which no line of the log may hold.
const THREAD_WORDS = ["webhook", "retries", "staging", "I'd go lower", "Jonas", "ENG-101", "in review", "cutover"]
// The message that says how long dual-write runs now, and the design document whose paragraph said it five minutes before.
const DUAL_WRITE_MESSAGE = { source: "slack", objectId: "message:C01/1792078500.000000" }
const DESIGN = { source: "gdrive", objectId: "document:billing-migration-design" }
const DUAL_WRITE = "How long does dual-write run before cutover?"
const MESSAGE_TEXT =
  "Updated the design doc: dual-write now runs for two weeks before cutover. One week would not cover a full invoice cycle."
const DESIGN_PARAGRAPH =
  "Every write goes to both the legacy tables and the ledger, behind a feature flag. Dual-write runs for two weeks before cutover."
// Each decision is free text, which code cannot compare: whether the two are one is the verdict's to say.
const TWO_WEEKS = "Dual-write runs for two weeks before cutover."
const MESSAGE_DECIDES = JSON.stringify({
  claims: [
    listed({ quote: "dual-write now runs for two weeks before cutover", speech_act: "states", new_topic: DUAL_WRITE, value: TWO_WEEKS })
  ]
})
const DESIGN_DECIDES = JSON.stringify({ claims: [listed({ line: 5, quote: TWO_WEEKS, new_topic: DUAL_WRITE, value: TWO_WEEKS })] })
const BOTH_THE_SAME = JSON.stringify({
  new_quote: "dual-write now runs for two weeks before cutover",
  old_quote: "Dual-write runs for two weeks before cutover",
  basis: "Both set the same length.",
  verdict: "same"
})

/**
 * A whole core that serves the development methods, with the small workspace loaded and a key for the scripted OpenAI unless told
 * otherwise. `extract` puts the unit that holds an object to the extraction model, over a connection of the test's own.
 */
async function extracting({ key = true } = {}) {
  const secrets = memorySecrets(key ? { "openai.apiKey": "made-up-openai-key-0123456789" } : {})
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const peer = await greetedPeer(testCore.core.socketPath)
  const extract = (object: { source: string; objectId: string }, id = 1): Promise<unknown> =>
    peer.request(id, "dev.extractUnit", { accountId: SAMPLE_ACCOUNT, ...object })
  return { ...testCore, llm: testCore.providers.openai, db: ownConnection(testCore), extract }
}

/** The meter's rows of the calls of the extraction model, oldest first. */
function extractionsMetered(db: Bench["db"]): unknown[] {
  return db.all("SELECT budget, outcome FROM model_call WHERE role = 'extract' ORDER BY rowid")
}

describe("dev.extractUnit", () => {
  test("puts the unit that holds the object to the extraction model and answers what code kept of the reply, a decision stored on its topic", async () => {
    const { llm, db, extract } = await extracting()
    llm.extractReply([THREAD_REPLY])

    expect(await extract(DECIDING)).toEqual(successOf(1, THREAD_READ))

    const [request] = llm.extractRequests
    expect(llm.extractRequests).toHaveLength(1)
    expect(JSON.stringify(request?.messages)).toContain("Agreed. Decision: cap webhook retries at 3.")
    expect(
      db.all(
        "SELECT e.type, c.predicate, c.value_text AS valueText FROM claim c JOIN entity e ON e.id = c.subject_id WHERE c.method = 'llm'"
      )
    ).toEqual([{ type: "topic", predicate: "decision", valueText: "Decision: cap webhook retries at 3" }])
  })

  test("has its call metered as one a developer asked for, under the reading's name", async () => {
    const { llm, db, extract } = await extracting()
    llm.extractReply([THREAD_REPLY])

    await extract(DECIDING)

    const [run] = db.all<{ derivationId: string }>("SELECT derivation_id AS derivationId FROM extraction_run")
    expect(db.all("SELECT role, budget, purpose_ref AS purposeRef FROM model_call WHERE role = 'extract'")).toEqual([
      { role: "extract", budget: "asked", purposeRef: run?.derivationId }
    ])
  })

  test("reads a unit already read in its state again, each time it is asked", async () => {
    const { llm, db, extract } = await extracting()
    llm.extractReplyAlways([THREAD_REPLY])

    const first = await extract(DECIDING, 1)
    const second = await extract(DECIDING, 2)

    expect([first, second]).toEqual([successOf(1, THREAD_READ), successOf(2, THREAD_READ)])
    expect(llm.extractRequests).toHaveLength(2)
    expect(extractionsMetered(db)).toEqual([
      { budget: "asked", outcome: "ok" },
      { budget: "asked", outcome: "ok" }
    ])
  })

  test("names a passed statement's item by the key people name it by, and stores its claim, which the tracker's own record bears out", async () => {
    const { llm, db, extract } = await extracting()
    llm.extractReply([
      JSON.stringify({
        claims: [
          listed({
            quote: "ENG-101 status: in review",
            speech_act: "states",
            subject: "S1",
            new_topic: "",
            predicate: "status",
            value: "in review"
          })
        ]
      })
    ])

    const answer = await extract(STATUS_LINE)

    expect(answer).toEqual(
      successOf(1, {
        ...THREAD_READ,
        proposed: 1,
        // In Review is a state of the category the tracker calls started.
        passed: [{ line: 1, speechAct: "states", subject: "ENG-101", predicate: "status", value: "started" }],
        stored: 1,
        dropped: { ...THREAD_READ.dropped, not_a_line: 0, quote: 0, speech_act: 0 }
      })
    )
    const issueEntity = entityIdOf({ accountId: SAMPLE_ACCOUNT, source: "linear", objectId: "issue:ENG-101" })
    expect(db.all("SELECT subject_id AS subjectId, predicate, value_text AS valueText, tier FROM claim WHERE method = 'llm'")).toEqual([
      { subjectId: issueEntity, predicate: "status", valueText: "In Review", tier: 2 }
    ])
  })

  test.each([
    ["an issue's own object, which code reads", { source: "linear", objectId: "issue:ENG-101" }, "not_read"],
    ["a person, who is in no unit", { source: "slack", objectId: "slack:user:U01" }, "not_read"],
    ["a direct message", { source: "slack", objectId: "message:D01/1791886500.000000" }, "direct_message"],
    ["a message its source has deleted", { source: "slack", objectId: "message:C01/1792587720.000000" }, "gone"],
    ["an object the account never held", { source: "slack", objectId: "message:C01/1790000000.000000" }, "gone"],
    ["an object of the account under another source", { source: "github", objectId: DECIDING.objectId }, "gone"]
  ])("puts nothing to the model for %s, and answers why", async (_what, object, why) => {
    const { llm, db, platform, extract } = await extracting()

    expect(await extract(object)).toEqual(successOf(1, { outcome: "skipped", why }))

    expect(llm.extractRequests).toEqual([])
    expect(extractionsMetered(db)).toEqual([])
    expect(platform.logger.records.filter((record) => record.level === "error")).toEqual([])
  })

  test("puts nothing to a model while no key serves the role", async () => {
    const { llm, db, extract } = await extracting({ key: false })

    expect(await extract(DECIDING)).toEqual(successOf(1, { outcome: "skipped", why: "no_model" }))

    expect(llm.extractRequests).toEqual([])
    expect(extractionsMetered(db)).toEqual([])
  })

  test("answers a call the provider refused as unanswered, and is not tried again", async () => {
    const { llm, extract } = await extracting()
    llm.extractReply([{ fail: new ProviderError("openai", "refused") }])

    expect(await extract(DECIDING)).toEqual(successOf(1, { outcome: "unanswered", why: "refused" }))

    expect(llm.extractRequests).toHaveLength(1)
  })

  test("is refused with rate_limited when the provider is, in the provider error's words", async () => {
    const { llm, db, extract } = await extracting()
    // It asks for a longer wait than a retry waits, so the call is not tried again.
    llm.extractReply([{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }])

    expect(await extract(DECIDING)).toEqual(errorOf(1, "rate_limited", "openai call failed: rate_limited (HTTP 429)"))

    expect(llm.extractRequests).toHaveLength(1)
    expect(db.all("SELECT 1 FROM extraction_run")).toEqual([])
  })

  test("puts a written decision that meets the one in force on its question, neither of which code can compare, to the verdict as work a developer asked for, under the reading's name, and files it by the verdict", async () => {
    const { llm, db, extract } = await extracting()
    llm.extractReply([MESSAGE_DECIDES]).extractReply([DESIGN_DECIDES]).verdictReply([BOTH_THE_SAME])

    await extract(DUAL_WRITE_MESSAGE, 1)
    const read = await extract(DESIGN, 2)

    expect(read).toMatchObject({ result: { outcome: "read", stored: 1 } })
    // The design document said it first, so it is the earlier of the two.
    const pair = {
      question: DUAL_WRITE,
      older: { line: DESIGN_PARAGRAPH, day: "2026-10-15" },
      newer: { line: MESSAGE_TEXT, day: "2026-10-15" }
    }
    expect(llm.verdictRequests.map(({ messages }) => messages)).toEqual([verdictRequest(pair, "asked").messages])
    const [design] = db.all<{ derivationId: string }>("SELECT derivation_id AS derivationId FROM extraction_run WHERE source = 'gdrive'")
    expect(db.all("SELECT budget, purpose_ref AS purposeRef FROM model_call WHERE role = 'extract' ORDER BY rowid").slice(1)).toEqual([
      { budget: "asked", purposeRef: design?.derivationId },
      { budget: "asked", purposeRef: design?.derivationId }
    ])
    // The same decision: filed on the topic the message founded, beside it.
    expect(db.all("SELECT DISTINCT subject_id FROM claim WHERE predicate = 'decision'")).toHaveLength(1)
  })

  test("writes nothing of the unit or the reply to the log, whether the unit is read, refused or left alone", async () => {
    const { llm, platform, extract } = await extracting()
    llm.extractReply([THREAD_REPLY]).extractReply([{ fail: new ProviderError("openai", "refused") }])

    await extract(DECIDING)
    await extract(DECIDING)
    await extract({ source: "slack", objectId: "message:D01/1791886500.000000" })

    expect(platform.logger.records.filter(({ event }) => event === "extracted")).toHaveLength(1)
    platform.logger.assertNoContent([...THREAD_WORDS, QUESTION, DECIDED, "page-break", "1793197800", "1791886500"])
  })
})

// Two decisions on one question, written by hand: the later moves the count to another day.
const MOVED_PAIR: MethodParams<"dev.judgeDecisions"> = {
  question: "Which day is the quoll count on?",
  older: { line: "Decided: the quoll count is on Mondays.", day: "2026-10-05" },
  newer: { line: "From next week the quoll count moves to Thursdays.", day: "2026-10-28" }
}
const MOVED_REPLY = {
  new_quote: "the quoll count moves to Thursdays",
  old_quote: "the quoll count is on Mondays",
  basis: "The later decision moves the count to another day.",
  verdict: "supersedes"
}
// The pair's words and the reply's, which no line of the log may hold.
const PAIR_WORDS = ["quoll", "Mondays", "Thursdays", "Decided", "next week", "another day"]

/**
 * A whole core that serves the development methods, with a key for the scripted OpenAI unless told otherwise. `judge` puts a pair to the
 * verdict over a connection of the test's own.
 */
async function judging({ key = true } = {}) {
  const secrets = memorySecrets(key ? { "openai.apiKey": "made-up-openai-key-0123456789" } : {})
  const testCore = await ownTestCore({ devMethods: true, secrets })
  const peer = await greetedPeer(testCore.core.socketPath)
  const judge = (pair: MethodParams<"dev.judgeDecisions">, id = 1): Promise<unknown> => peer.request(id, "dev.judgeDecisions", pair)
  return { ...testCore, llm: testCore.providers.openai, db: ownConnection(testCore), judge }
}

/** A verdict's reply, as the model would write it, with the fields given in place of the moved pair's. */
function replyOf(fields: Partial<typeof MOVED_REPLY> = {}): string {
  return JSON.stringify({ ...MOVED_REPLY, ...fields })
}

describe("dev.judgeDecisions", () => {
  test("puts the pair to the model of the extract role, at effort low, and answers its verdict once both quotes of the reply stand in their lines", async () => {
    const { llm, judge } = await judging()
    // A reply arrives in pieces, and is read once it is whole.
    const reply = replyOf()
    llm.verdictReply([reply.slice(0, 40), reply.slice(40)])

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "judged", verdict: "supersedes", quotesFound: true }))

    const { budget: _budget, signal: _signal, ...sent } = verdictRequest(MOVED_PAIR, "asked")
    expect(llm.verdictRequests).toEqual([
      { ...sent, model: CATALOG.openai.roles.extract.model, effort: "low", signal: expect.any(AbortSignal) }
    ])
    expect([llm.requests, llm.extractRequests]).toEqual([[], []])
  })

  test("has its call metered as one a developer asked for, for no purpose", async () => {
    const { llm, db, judge } = await judging()
    llm.verdictReply([replyOf()])

    await judge(MOVED_PAIR)

    expect(db.all("SELECT role, budget, purpose_ref AS purposeRef, outcome FROM model_call")).toEqual([
      { role: "extract", budget: "asked", purposeRef: null, outcome: "ok" }
    ])
  })

  test.each(["same", "compatible", "scoped", "conflicts"])("answers the verdict %s as the model gave it", async (verdict) => {
    const { llm, judge } = await judging()
    llm.verdictReply([replyOf({ verdict })])

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "judged", verdict, quotesFound: true }))
  })

  test.each([
    ["the later decision's quote is not in its line", { new_quote: "the quoll count moves to Fridays" }],
    ["the earlier decision's quote is in the later's line alone", { old_quote: "the quoll count moves to Thursdays" }],
    ["a quote is shorter than a statement's quote may be", { old_quote: "Mondays" }]
  ])("answers compatible, with the quotes not found, where %s", async (_where, fields) => {
    const { llm, judge } = await judging()
    llm.verdictReply([replyOf(fields)])

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "judged", verdict: "compatible", quotesFound: false }))
  })

  test("answers a call the provider refused as unanswered, and is not tried again", async () => {
    const { llm, judge } = await judging()
    llm.verdictReply([{ fail: new ProviderError("openai", "refused") }])

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "unanswered", why: "refused" }))

    expect(llm.verdictRequests).toHaveLength(1)
  })

  test("answers a reply code cannot read as unanswered", async () => {
    const { llm, judge } = await judging()
    llm.verdictReply(["The later decision replaces the earlier one."])

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "unanswered", why: "unreadable" }))
  })

  test("puts nothing to a model while no key serves the role, and answers that it skipped the pair", async () => {
    const { llm, db, judge } = await judging({ key: false })

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "skipped", why: "no_model" }))

    expect(llm.verdictRequests).toEqual([])
    expect(db.all("SELECT 1 FROM model_call")).toEqual([])
  })

  test("asks which model serves the role without logging a stored setting that no longer fits: a call of the model logs it", async () => {
    const { platform, db, judge } = await judging({ key: false })
    writeSetting(db, "answer.notes", ["what the okapi typed"])
    const before = platform.logger.records.length

    expect(await judge(MOVED_PAIR)).toEqual(successOf(1, { outcome: "skipped", why: "no_model" }))

    expect(platform.logger.records.slice(before).filter(({ event }) => event === "setting_invalid")).toEqual([])
  })

  test.each([
    // It asks for a longer wait than a retry waits, so the call is not tried again.
    ["rate_limited", new ProviderError("openai", "rate_limited", 429, 30_000), "openai call failed: rate_limited (HTTP 429)"],
    ["auth", new ProviderError("openai", "auth", 401), "openai call failed: auth (HTTP 401)"]
  ])("is refused with unavailable when the provider fails with %s, in the provider error's words", async (_failure, fail, message) => {
    const { llm, judge } = await judging()
    llm.verdictReply([{ fail }])

    expect(await judge(MOVED_PAIR)).toEqual(errorOf(1, "unavailable", message))

    expect(llm.verdictRequests).toHaveLength(1)
  })

  test("calls the model off when the connection that asked closes before the verdict comes back", async () => {
    const judged = await judging()
    const { core, llm } = judged
    llm.verdictReply([{ pauseMs: 20_000 }, replyOf()])
    const peer = await greetedPeer(core.socketPath)
    peer.sendJson(requestOf(1, "dev.judgeDecisions", MOVED_PAIR))
    await until(judged, () => llm.verdictRequests.length > 0)
    const [request] = llm.verdictRequests
    const whileJudged = request?.signal?.aborted

    peer.close()
    await until(judged, () => request?.signal?.aborted === true)

    expect(whileJudged).toBe(false)
  })

  test("writes nothing of the question, either line or the reply to the log, whether the pair is judged, refused or fails", async () => {
    const { llm, platform, judge } = await judging()
    llm
      .verdictReply([replyOf()])
      .verdictReply([{ fail: new ProviderError("openai", "refused") }])
      .verdictReply([{ fail: new ProviderError("openai", "rate_limited", 429, 30_000) }])

    await judge(MOVED_PAIR, 1)
    await judge(MOVED_PAIR, 2)
    await judge(MOVED_PAIR, 3)

    platform.logger.assertNoContent([...PAIR_WORDS, MOVED_PAIR.question])
  })
})

// A direct message of the small workspace and its ticket's own text: the reading for claims reads neither.
const DIRECT_MESSAGE = { source: "slack", objectId: "message:D01/1791886500.000000" }
const TICKET_TEXT = { source: "linear", objectId: "issue:ENG-101" }
// How each leg of a search ended when every leg ended well.
const EVERY_LEG_OK = { exact: "ok", keyword: "ok", vector: "ok" } as const

/** A whole core that serves the development methods, with the small workspace loaded, over a connection of the test's own. */
async function listingAndPacking() {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE) })
  await testCore.client.call("dev.seed", { path: SMALL_WORKSPACE })
  const peer = await greetedPeer(testCore.core.socketPath)
  const { hits } = await testCore.client.call("search.query", { query: "webhook retries", limit: 3 })
  const found = hits.map(({ chunkId, legs }) => ({ chunkId, legs }))
  const pack = (params: MethodParams<"dev.packEvidence">, id = 1): Promise<unknown> => peer.request(id, "dev.packEvidence", params)
  return { ...testCore, db: ownConnection(testCore), peer, found, pack }
}

describe("dev.listUnits", () => {
  test("lists no unit the reading for claims never reads: an item's own text and a direct message are in none it lists", async () => {
    const { client } = await listingAndPacking()

    const { units } = await client.call("dev.listUnits", { accountId: SAMPLE_ACCOUNT })

    expect(units.length).toBeGreaterThan(0)
    expect(units).not.toContainEqual(DIRECT_MESSAGE)
    expect(units).not.toContainEqual(TICKET_TEXT)
  })

  test("is refused with not_found for an account the core does not hold", async () => {
    const { peer } = await listingAndPacking()

    expect(await peer.request(1, "dev.listUnits", { accountId: "fixture-nowhere" })).toEqual(
      errorOf(1, "not_found", "dev.listUnits was given an account the core does not hold")
    )
  })
})

describe("dev.packEvidence", () => {
  test("packs none of the hits once one names a chunk that is gone: that one has changed, and the others are left beside it", async () => {
    const { found, pack } = await listingAndPacking()
    const gone = { chunkId: "made-up-chunk-that-is-gone", legs: ["keyword" as const] }

    const packed = await pack({ hits: [...found, gone], legs: EVERY_LEG_OK })

    expect(found.length).toBeGreaterThan(1)
    expect(packed).toEqual(
      successOf(1, {
        excerpts: [],
        evidence: wrapExcerpts([]),
        dropped: [...found.map(({ chunkId }) => ({ chunkId, why: "source_stale" })), { chunkId: gone.chunkId, why: "changed" }]
      })
    )
  })

  test("packs none of the hits that search by meaning alone found while the search by word ended well, and packs them while answer.withdraw is on", async () => {
    const { client, found, pack } = await listingAndPacking()
    const byMeaning = found.map(({ chunkId }) => ({ chunkId, legs: ["vector" as const] }))

    const without = await pack({ hits: byMeaning, legs: EVERY_LEG_OK }, 1)
    await client.call("settings.set", { changes: { "answer.withdraw": true } })
    const withdrawing = await pack({ hits: byMeaning, legs: EVERY_LEG_OK }, 2)

    expect(without).toEqual(
      successOf(1, { excerpts: [], evidence: wrapExcerpts([]), dropped: found.map(({ chunkId }) => ({ chunkId, why: "nothing_found" })) })
    )
    expect(withdrawing).toMatchObject({ id: 2, result: { excerpts: found.map(({ chunkId }) => ({ kind: "hit", chunkId })), dropped: [] } })
  })

  test("asks no model and records no read: a pack leaves the core only as the caller sends it on", async () => {
    const { db, providers, found, pack } = await listingAndPacking()

    expect(await pack({ hits: found, legs: EVERY_LEG_OK })).toMatchObject({ result: { dropped: [] } })

    expect([providers.openai.requests, providers.anthropic.requests]).toEqual([[], []])
    expect(db.all("SELECT 1 FROM model_call")).toEqual([])
    expect(db.all("SELECT 1 FROM read_audit")).toEqual([])
  })

  test("is refused with invalid_params for more hits than a pack is built from, and for one hit twice", async () => {
    const { found, pack } = await listingAndPacking()
    const [hit = { chunkId: "none", legs: [] }] = found
    const tooMany = Array.from({ length: 13 }, (_, index) => ({ ...hit, chunkId: `made-up-chunk-${index}` }))

    expect(await pack({ hits: tooMany, legs: EVERY_LEG_OK }, 1)).toEqual(
      errorOf(1, "invalid_params", "dev.packEvidence was given 13 hits, more than the 12 a pack is built from")
    )
    expect(await pack({ hits: [hit, hit], legs: EVERY_LEG_OK }, 2)).toEqual(
      errorOf(2, "invalid_params", "dev.packEvidence was given one hit twice")
    )
  })

  test("writes nothing of the hits or the pack to the log", async () => {
    const { platform, found, pack } = await listingAndPacking()

    await pack({ hits: found, legs: EVERY_LEG_OK })

    platform.logger.assertNoContent(["webhook", "retries", ...found.map(({ chunkId }) => chunkId)])
  })
})
