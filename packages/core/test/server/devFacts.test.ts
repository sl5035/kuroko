import fs from "node:fs"
import path from "node:path"
import { expect, test } from "vitest"
import type { SourceEvent } from "../../src/connectors/contract"
import { servingExtractionModel } from "../../src/ingest/extract"
import { VERDICT_ROLE } from "../../src/ingest/verdictPrompt"
import { recomputeKey } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { CATALOG } from "../../src/models/catalog"
import { servingModel } from "../../src/models/config"
import { createRanker } from "../../src/index/ranking"
import { devHandlers } from "../../src/server/dev"
import { finishAnswer, insertAnswer } from "../../src/store/answers"
import { insertClaim, type FactKey } from "../../src/store/claims"
import { readSettings } from "../../src/store/settings"
import { createTestPlatform } from "../../src/testing/index"
import { at, comment, issue, message, MINUTE, openBench, removal } from "../ingest/support"
import { said } from "../ledger/support"
import { ownTempHome } from "../platform/support"
import { insert } from "../store/migrations/support"
import { believedOf } from "../store/timelineTables/support"
import { eventOf, greetedPeer, listeningPeer, modelsOver, serveRpc } from "./support"

/** A question the made-up chat settled: a subject of no account. */
const TOPIC = "topic-rollout"
const DECISION: FactKey = { subjectId: TOPIC, predicate: "decision" }
const KICKOFF = message("m-kickoff", { text: "The rollout starts on Monday." })

function lines(events: SourceEvent[]): string {
  return events.map((event) => `${JSON.stringify(event)}\n`).join("")
}

test("dev.seed tells whoever asked to hear of it which subjects' facts a deletion it loaded changed", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "chat.jsonl"), lines([KICKOFF]))
  const { models } = modelsOver(bench)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    extractionModel: () => null,
    verdictModel: () => null,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  // A folder's account is named after the folder.
  const accountId = "fixture-team"
  const first = await peer.request(1, "dev.seed", { path: folder })
  // What a job that reads the message would have stored of it: that the rollout is decided for Monday.
  insert(bench.db, "entity", { id: TOPIC, type: "topic", label: "When does the rollout start?", created_at: at(0) })
  const kickoff = { accountId, source: "slack", objectId: "m-kickoff" }
  insertClaim(bench.db, said({ key: DECISION, kind: "text", tier: 2, value: "monday", at: at(0), object: kickoff }))
  recomputeKey(bench.db, DECISION, at(1))
  const before = believedOf(bench.db, DECISION)
  const listener = await listeningPeer(socketPath, ["facts.changed"])
  fs.appendFileSync(path.join(folder, "chat.jsonl"), lines([removal("tombstone", KICKOFF, at(0, 30))]))
  // A load takes what has happened by now, and the deletion is half a minute on.
  bench.clock.advance(MINUTE)

  const again = await peer.request(2, "dev.seed", { path: folder })

  expect(first).toMatchObject({ result: { accountId, events: 1 } })
  expect(before).toBe("monday[10-10T09:00,open)")
  expect(again).toMatchObject({ result: { accountId, events: 2 } })
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [TOPIC] }))
  expect(believedOf(bench.db, DECISION)).toBe("")
  expect(bench.db.all("SELECT id FROM entity")).toEqual([])
  // The connection that asked for the load did not ask to hear of facts: it was sent its two answers and nothing else.
  expect(peer.unread()).toEqual([])
})

test("dev.seed tells of the answers a deletion it loaded erased, and then of the subjects whose facts the deletion changed", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  fs.writeFileSync(path.join(folder, "chat.jsonl"), lines([KICKOFF]))
  const { models } = modelsOver(bench)
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    extractionModel: () => null,
    verdictModel: () => null,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  await peer.request(1, "dev.seed", { path: folder })
  const kickoff = { accountId: "fixture-team", source: "slack", objectId: "m-kickoff" }
  insert(bench.db, "entity", { id: TOPIC, type: "topic", label: "When does the rollout start?", created_at: at(0) })
  insertClaim(bench.db, said({ key: DECISION, kind: "text", tier: 2, value: "monday", at: at(0), object: kickoff }))
  recomputeKey(bench.db, DECISION, at(1))
  // An answer whose model was sent the message.
  insertAnswer(bench.db, {
    id: "answer-1",
    meetingId: null,
    askedAt: at(1),
    trigger: "typed",
    question: "When does the rollout start?",
    promptVersion: "made-up"
  })
  finishAnswer(bench.db, "answer-1", {
    state: "cited",
    reason: null,
    text: "The rollout starts on Monday [E1]",
    lines: null,
    checkVersion: null,
    timings: { retrievalMs: 35, firstTextMs: 480, firstLineMs: 515, firstConfirmedMs: null, totalMs: 650 },
    citations: [],
    objects: [kickoff]
  })
  const listener = await listeningPeer(socketPath, ["answers.changed", "facts.changed"])
  fs.appendFileSync(path.join(folder, "chat.jsonl"), lines([removal("tombstone", KICKOFF, at(0, 30))]))
  bench.clock.advance(MINUTE)

  await peer.request(2, "dev.seed", { path: folder })

  expect(await listener.nextJson()).toEqual(eventOf("answers.changed", { answerIds: ["answer-1"] }))
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [TOPIC] }))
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
    extractionModel: () => null,
    verdictModel: () => null,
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

test("dev.extractUnit tells whoever asked to hear of it whose facts its reading changed, once they are stored", async () => {
  const bench = openBench()
  const folder = path.join(ownTempHome().home, "team")
  fs.mkdirSync(folder)
  // The comment, made on Saturday 2026-10-10, moves the issue's due date of 2026-11-21 to the Friday after it.
  const ticket = issue("issue-1", { key: "ENG-101", fields: { status: "In Review", assignee: null, dueDate: "2026-11-21" } })
  const slipping = comment("c1", { parentId: "issue-1", text: "ENG-101 slips to Friday: the review needs another pass." })
  fs.writeFileSync(path.join(folder, "tracker.jsonl"), lines([ticket, slipping]))
  const { models, providers, secrets } = modelsOver(bench, ["openai"])
  const extractionModel = (): string | null => servingExtractionModel(bench.db, secrets, CATALOG)
  const verdictModel = (): string | null =>
    servingModel(VERDICT_ROLE, readSettings(bench.db, bench.logger), secrets, CATALOG)?.model ?? null
  const handlers = devHandlers({
    ...bench,
    models,
    rank: createRanker({ ...bench, models }),
    files: createTestPlatform().files,
    extractionModel,
    verdictModel,
    wake: () => {}
  })
  const { socketPath } = await serveRpc(handlers, undefined, { devMethods: true })
  const peer = await greetedPeer(socketPath)
  await peer.request(1, "dev.seed", { path: folder })
  const listener = await listeningPeer(socketPath, ["facts.changed"])
  const slips = {
    line: 1,
    quote: "ENG-101 slips to Friday",
    basis: "The comment moves the issue's due date.",
    speech_act: "states",
    subject: "S1",
    new_topic: "",
    predicate: "due_date",
    value: "Friday",
    person: "",
    date_phrase: "Friday",
    date_iso: "2026-10-16",
    since_phrase: "",
    since_iso: "",
    replaces: ""
  }
  providers.openai.extractReply([JSON.stringify({ claims: [slips] })])

  const read = await peer.request(2, "dev.extractUnit", { accountId: "fixture-team", source: "linear", objectId: "c1" })

  expect(read).toMatchObject({ result: { outcome: "read", stored: 1 } })
  const subjectId = entityIdOf({ accountId: "fixture-team", source: "linear", objectId: "issue-1" })
  expect(await listener.nextJson()).toEqual(eventOf("facts.changed", { subjectIds: [subjectId] }))
  // The connection that asked for the reading did not ask to hear of facts.
  expect(peer.unread()).toEqual([])
})
