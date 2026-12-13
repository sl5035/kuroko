import fs from "node:fs"
import path from "node:path"
import { expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { entityIdOf } from "../../src/ledger/ids"
import { createRanker } from "../../src/index/ranking"
import { devHandlers } from "../../src/server/dev"
import { finishAnswer, insertAnswer } from "../../src/store/answers"
import { type FactKey } from "../../src/store/claims"
import { createTestPlatform } from "../../src/testing/index"
import { at, issue, MINUTE, openBench, removal } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { believedOf } from "../store/timelineTables/support"
import { eventOf, greetedPeer, listeningPeer, modelsOver, serveRpc } from "./support"

/** The made-up tracker's issue, and the state it is in as its facts hold it once a folder's account has loaded it. */
const TICKET = issue("issue-1")
const SUBJECT = entityIdOf({ accountId: "fixture-team", source: "linear", objectId: "issue-1" })
const STATUS: FactKey = { subjectId: SUBJECT, predicate: "status" }

function lines(events: SourceEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("")
}

test("dev.seed tells whoever asked to hear of it which subjects' facts a deletion it loaded changed", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([TICKET]))
  const { models } = modelsOver(bench)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  // A folder's account is named after the folder.
  const accountId = "fixture-team"
  const first = await peer.request(1, "dev.seed", { path: folder })
  const before = believedOf(bench.db, STATUS)
  const listener = await listeningPeer(socketPath, ["facts.changed"])
  fs.appendFileSync(path.join(folder, "tracker.jsonl"), lines([removal("tombstone", TICKET, at(0, 30))]))
  // A load takes what has happened by now, and the deletion is half a minute on.
  bench.clock.advance(MINUTE)

  const again = await peer.request(2, "dev.seed", { path: folder })

  expect(first).toMatchObject({ result: { accountId, events: 1 } })
  expect(before).toBe("in progress[10-10T09:00,open)")
  expect(again).toMatchObject({ result: { accountId, events: 2 } })
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [SUBJECT] }))
  expect(believedOf(bench.db, STATUS)).toBe("")
  expect(bench.db.all("SELECT id FROM entity")).toEqual([])
  // The connection that asked for the load did not ask to hear of facts: it was sent its two answers and nothing else.
  expect(peer.unread()).toEqual([])
})

test("dev.seed tells of the answers a deletion it loaded erased, and then of the subjects whose facts the deletion changed", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([TICKET]))
  const { models } = modelsOver(bench)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  await peer.request(1, "dev.seed", { path: folder })
  const ticket = { accountId: "fixture-team", source: "linear", objectId: "issue-1" }
  // An answer whose model was sent the issue.
  insertAnswer(bench.db, {
    id: "answer-1",
    meetingId: null,
    askedAt: at(1),
    trigger: "typed",
    question: "What state is ENG-142 in?",
    promptVersion: "made-up"
  })
  finishAnswer(bench.db, "answer-1", {
    state: "cited",
    reason: null,
    text: "ENG-142 is In Progress [E1]",
    lines: null,
    checkVersion: null,
    timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
    citations: [],
    objects: [ticket]
  })
  const listener = await listeningPeer(socketPath, ["answers.changed", "facts.changed"])
  fs.appendFileSync(path.join(folder, "tracker.jsonl"), lines([removal("tombstone", TICKET, at(0, 30))]))
  bench.clock.advance(MINUTE)

  await peer.request(2, "dev.seed", { path: folder })

  expect(await listener.nextJson()).toEqual(eventOf("answers.changed", { answerIds: ["answer-1"] }))
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [SUBJECT] }))
})

test("dev.seed tells whoever asked to hear of it whose facts it read from the items it loaded", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([issue("issue-1"), issue("issue-2", { key: "ENG-143" })]))
  const { models } = modelsOver(bench)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  const listener = await listeningPeer(socketPath, ["facts.changed"])
  const subjectOf = (objectId: string): string => entityIdOf({ accountId: "fixture-team", source: "linear", objectId })

  const loaded = await peer.request(1, "dev.seed", { path: folder })

  expect(loaded).toMatchObject({ result: { accountId: "fixture-team", events: 2 } })
  // One reading for each item, told as it is stored: the state each issue is in.
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [subjectOf("issue-1")] }))
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [subjectOf("issue-2")] }))
  expect(bench.db.all("SELECT kind FROM job")).toEqual([])
  expect(peer.unread()).toEqual([])
})
