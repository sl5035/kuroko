import {
  JSON_RPC_ERROR_RESPONSE_SCHEMA,
  JSON_RPC_SUCCESS_RESPONSE_SCHEMA,
  METHOD_NAMES,
  type MethodName,
  type MethodParams,
  METHODS,
  PROTOCOL_VERSION
} from "@kuroko/protocol"
import { describe, expect, test } from "vitest"
import { personRef } from "../../src/connectors/contract"
import { CONNECTORS } from "../../src/connectors/registry"
import { isoTime } from "../../src/ingest/encoding"
import { identityIdOf, principalIdOf } from "../../src/ledger/ids"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { ScriptedSource } from "../../src/testing/index"
import { ownConnection } from "../component/support"
import { checkEnded, clockAfter, connectPeer, greetedPeer, ownTestCore, type Peer, SMALL_WORKSPACE } from "./support"

/** What a valid call may refer to in a core that has loaded the small workspace, held a meeting and connected an account. */
interface Loaded {
  /** The id of a chunk the core holds. */
  chunkId: string
  /** The id of a finished meeting the core keeps. */
  meetingId: string
  /** The id of an answer the core holds. */
  answerId: string
  /** The id of an account the core connected itself, which holds its secret, has passed a check and is set to read `issues`. */
  accountId: string
  /** When the sweep of that account's `issues` was held back, which names it. */
  sweepHeldAt: string
}

// The secret the loaded core's account holds. A valid call hands over this very one: another is not always taken.
const HELD_SECRET = "made-up-quoll-token"
// The small workspace's two people of GitHub, each known by a login alone, whom nothing joins: one can be merged into the other.
const GITHUB_PEOPLE = { personId: githubPerson("4101"), intoPersonId: githubPerson("4102") }

// One valid call for every method: adding a method to the protocol's table without adding it here does not compile.
const VALID_PARAMS: { [M in MethodName]: (loaded: Loaded) => MethodParams<M> } = {
  hello: () => ({ client: "zebra-client", protocolVersion: PROTOCOL_VERSION }),
  health: () => ({}),
  shutdown: () => ({}),
  "system.resumed": () => ({}),
  "doctor.run": () => ({}),
  "doctor.checkStore": () => ({}),
  "diagnostics.report": () => ({}),
  "events.subscribe": () => ({ topics: ["core.status"] }),
  "events.unsubscribe": () => ({ topics: ["core.status"] }),
  "secrets.set": () => ({ name: "openai.apiKey", value: "made-up-quoll-key" }),
  "secrets.status": () => ({}),
  "settings.get": () => ({}),
  "settings.update": () => ({ changes: { "answer.notes": "The okapi-word team is mine." } }),
  "settings.set": () => ({ changes: { "answer.notes": "The okapi-word team is mine." } }),
  "models.list": () => ({ provider: "openai" }),
  "search.query": () => ({
    query: "okapi-word webhook retries",
    limit: 5,
    sources: ["slack", "gdrive"],
    since: "2026-10-01T00:00:00.000Z"
  }),
  "search.open": ({ chunkId }) => ({ chunkId }),
  "sources.list": () => ({}),
  "sources.connect": () => ({ source: "fixture", label: "The okapi-word tracker" }),
  "sources.setSecret": ({ accountId }) => ({ accountId, slot: "token", value: HELD_SECRET }),
  "sources.check": ({ accountId }) => ({ accountId }),
  "sources.configure": ({ accountId }) => ({ accountId, containers: ["issues"], since: null }),
  "sources.pause": ({ accountId }) => ({ accountId }),
  "sources.resume": ({ accountId }) => ({ accountId }),
  "sources.syncNow": ({ accountId }) => ({ accountId }),
  "sources.sweepNow": ({ accountId }) => ({ accountId }),
  "sources.confirmSweep": ({ accountId, sweepHeldAt }) => ({ accountId, stream: "issues", at: sweepHeldAt }),
  "sources.remove": ({ accountId }) => ({ accountId }),
  "sources.replaceCredential": ({ accountId }) => ({ accountId, secrets: { token: "made-up-quoll-token-2" } }),
  "facts.get": () => ({ key: "ENG-101" }),
  "people.list": () => ({}),
  "people.merge": () => GITHUB_PEOPLE,
  "people.undo": () => ({ decision: 1 }),
  "answer.ask": ({ meetingId }) => ({ question: "What did the okapi-word team decide about webhook retries?", meetingId }),
  "answer.cancel": ({ answerId }) => ({ answerId }),
  "answer.feedback": ({ answerId }) => ({ answerId, verdict: "right" }),
  "answer.get": ({ answerId }) => ({ answerId }),
  "usage.summary": () => ({ since: "2026-10-01T00:00:00.000Z" }),
  "usage.budget": () => ({}),
  "index.rebuild": () => ({}),
  "facts.rebuild": () => ({}),
  "session.start": () => ({ title: "The okapi-word review", keep: false, source: "transcript" }),
  "session.pause": () => ({}),
  "session.resume": () => ({}),
  "session.finish": () => ({}),
  "session.discard": () => ({}),
  "session.get": () => ({}),
  "session.transcriptEvent": () => ({ kind: "final", channel: "system", text: "The okapi-word count is in.", startMs: 0, endMs: 900 }),
  "meetings.list": () => ({ limit: 5, before: "2027-01-01T00:00:00.000Z" }),
  "meetings.get": ({ meetingId }) => ({ meetingId }),
  "meetings.delete": ({ meetingId }) => ({ meetingId }),
  "suggestion.get": () => ({}),
  // The loaded core's answer was asked for, so it is shown already: opening it, or taking a chip of it away, changes nothing.
  "suggestion.open": ({ answerId }) => ({ answerId }),
  "suggestion.dismiss": ({ answerId }) => ({ answerId }),
  "calendar.events": () => ({}),
  "calendar.match": () => ({ event: null }),
  "audit.sends": () => ({ since: "2026-10-01T00:00:00.000Z" }),
  "audit.reads": () => ({ since: "2026-10-01T00:00:00.000Z", limit: 5 }),
  "dev.seed": () => ({ path: SMALL_WORKSPACE }),
  "dev.embedQuestion": () => ({ text: "How many quolls were counted?" }),
  // A line that cites an excerpt its pack lacks is dropped in code: the call is answered by a core that holds no key.
  "dev.checkLine": () => ({
    question: "Who owns the okapi-word migration?",
    line: { text: "The okapi-word team owns it.", cites: [2] },
    pack: [{ source: "linear", objectId: "issue:ENG-101" }]
  }),
  // The decision in the loaded workspace's thread on webhook retries: the loaded core holds no key, so no model is asked.
  "dev.extractUnit": () => ({ accountId: "fixture-small", source: "slack", objectId: "message:C01/1793197800.000000" }),
  // Two decisions on one question, which the loaded core skips: it holds no key, so no model judges them.
  "dev.judgeDecisions": () => ({
    question: "How often is the okapi-word count taken?",
    older: { line: "The okapi-word count is taken every week.", day: "2026-10-05" },
    newer: { line: "From now on the okapi-word count is taken every day.", day: "2026-10-28" }
  }),
  "dev.listUnits": () => ({ accountId: "fixture-small" }),
  // The hit the loaded core's search found, packed as the fast path would pack it: no model is asked.
  "dev.packEvidence": ({ chunkId }) => ({ hits: [{ chunkId, legs: ["keyword"] }], legs: { exact: "ok", keyword: "ok", vector: "ok" } }),
  // The loaded core holds no key, so its question has no vector: the ranking orders what the words found, and no model is asked.
  "dev.rankEvidence": () => ({ question: "Who owns the okapi-word migration?" }),
  // The loaded core holds no key, so its model for deep answers cannot be offered tools: nothing is recorded, and no model is asked.
  "dev.deepAnswer": () => ({ question: "Who owns the okapi-word migration?", tools: ["search", "read"] }),
  "dev.answerCalls": ({ answerId }) => ({ answerId })
}

const STARTED: [method: MethodName, params: unknown] = ["session.start", { source: "transcript" }]

// What has to have happened on a connection before a valid call of these can be answered: a session of its own to act on, a key
// for the model that embeds, the key of the provider whose models are listed, which the loaded core does not hold, or the merge to undo.
const FIRST: Partial<Record<MethodName, [method: MethodName, params: unknown][]>> = {
  "models.list": [["secrets.set", { name: "openai.apiKey", value: "made-up-quoll-key" }]],
  "people.undo": [["people.merge", GITHUB_PEOPLE]],
  "session.pause": [STARTED],
  "session.resume": [STARTED, ["session.pause", {}]],
  "session.finish": [STARTED],
  "session.discard": [STARTED],
  "session.transcriptEvent": [STARTED],
  // Both of the calendar's switches are off on the loaded core, and a start holds its meeting all the same.
  "calendar.match": [STARTED],
  "dev.embedQuestion": [["secrets.set", { name: "openai.apiKey", value: "made-up-key-for-the-contract" }]]
}

// No method takes any of these.
const WRONG_SHAPES: [label: string, params: unknown][] = [
  ["a string", "wombat-value"],
  ["a number", 7],
  ["null", null],
  ["an array", ["wombat-value"]],
  ["an object with a member no method takes", { numbatKey: "wombat-value" }],
  ["missing", undefined]
]

const DEV_METHODS = METHOD_NAMES.filter((method) => METHODS[method].dev)

/** A connection to a whole core that may call the method: every method but hello needs hello first. */
async function peerFor(method: MethodName, socketPath: string): Promise<Peer> {
  return method === "hello" ? connectPeer(socketPath) : greetedPeer(socketPath)
}

/** The person made for one of the small workspace's identities of GitHub, by its id there, in the account a seed of it makes. */
function githubPerson(id: string): string {
  return principalIdOf(identityIdOf("fixture-small", "github", personRef("github", id)))
}

/**
 * A whole core that serves every method, has loaded the small workspace, has held one meeting, has been asked a question
 * and has connected, checked and set up an account of a scripted source, so that each method has something to answer about.
 */
async function loadedCore() {
  const tracker = new ScriptedSource()
  tracker.stream("issues")
  const connectors = { ...CONNECTORS, fixture: tracker.entry }
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), connectors })
  const { client } = testCore
  await client.call("dev.seed", { path: SMALL_WORKSPACE })
  const { hits } = await client.call("search.query", { query: "webhook retries", limit: 1 })
  const [hit] = hits
  if (hit === undefined) throw new Error("the small workspace gave no hit to open")
  await client.call("session.start", { source: "transcript" })
  await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: "The heron count is in.", startMs: 0, endMs: 900 })
  const { meetingId } = await client.call("session.finish", {})
  // The background work took the meeting's line while the meeting was live, and rests: begun then, the rest ends only on the clock.
  testCore.platform.clock.advance(MEETING_REST_MS)
  const { answerId } = await client.call("answer.ask", { question: "What is the cap on webhook retries?" })
  const { accountId } = await client.call("sources.connect", { source: "fixture" })
  await client.call("sources.setSecret", { accountId, slot: "token", value: HELD_SECRET })
  await client.subscribe(["sources.changed"])
  const checked = checkEnded(client, accountId)
  await client.call("sources.check", { accountId })
  await checked
  await client.call("sources.configure", { accountId, containers: ["issues"], since: null })
  // A sweep is held back a day after its stream was chosen at the soonest, so the one of `issues` is held back here by hand.
  const sweepHeldAt = isoTime(testCore.platform.clock.now())
  ownConnection(testCore).run(
    "UPDATE sweep SET phase = 'held', held_at = ? WHERE account_id = ? AND stream = 'issues'",
    sweepHeldAt,
    accountId
  )
  return { ...testCore, loaded: { chunkId: hit.chunkId, meetingId, answerId, accountId, sweepHeldAt } }
}

describe("the protocol's method table", () => {
  test("is covered here method for method", () => {
    expect(Object.keys(VALID_PARAMS).sort()).toEqual([...METHOD_NAMES].sort())
  })
})

describe.each(METHOD_NAMES)("%s, called on a core over its socket", (method) => {
  test("has a handler, whose result for a valid call fits the method's result schema", async () => {
    const { core, platform, loaded } = await loadedCore()
    const peer = await peerFor(method, core.socketPath)
    for (const [index, [first, params]] of (FIRST[method] ?? []).entries()) await peer.request(`first-${index}`, first, params)

    const answer = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request("id-plugh-42", method, VALID_PARAMS[method](loaded)))

    expect(answer.id).toBe("id-plugh-42")
    expect(METHODS[method].result.safeParse(answer.result)).toMatchObject({ success: true })
    expect(platform.logger.records.filter((record) => record.level === "error")).toEqual([])
    platform.logger.assertNoContent(["zebra-client", "id-plugh-42", "okapi-word", "quoll"])
  })

  test.each(WRONG_SHAPES)("refuses params that are %s with invalid_params", async (_label, params) => {
    const { core, platform } = await ownTestCore({ devMethods: true })
    const peer = await peerFor(method, core.socketPath)

    const refusal = JSON_RPC_ERROR_RESPONSE_SCHEMA.parse(await peer.request(7, method, params))

    expect(refusal.id).toBe(7)
    expect(refusal.error.data.code).toBe("invalid_params")
    expect(refusal.error.message).toMatch(new RegExp(`^${method.replace(".", "\\.")} params are invalid: `))
    expect(JSON.stringify(refusal)).not.toMatch(/wombat|numbat/)
    platform.logger.assertNoContent(["wombat-value", "numbatKey"])
  })
})

describe("answer.ask, called on a core over its socket in each shape it takes", () => {
  const QUESTION = "What did the okapi-word team decide about webhook retries?"

  test.each<[string, (loaded: Loaded) => MethodParams<"answer.ask">]>([
    ["a question alone", () => ({ question: QUESTION })],
    ["a question with the meeting it is asked in", ({ meetingId }) => ({ question: QUESTION, meetingId })],
    ["a meeting alone, whose last line of the other side is then the question", ({ meetingId }) => ({ meetingId })],
    ["an answer alone, whose question is then asked once more", ({ answerId }) => ({ again: answerId })]
  ])("takes %s, and answers with the id of an answer it holds", async (_shape, params) => {
    const { core, client, platform, loaded } = await loadedCore()
    const peer = await greetedPeer(core.socketPath)

    const answer = JSON_RPC_SUCCESS_RESPONSE_SCHEMA.parse(await peer.request("id-plugh-42", "answer.ask", params(loaded)))

    const { answerId } = METHODS["answer.ask"].result.parse(answer.result)
    expect(await client.call("answer.get", { answerId })).toMatchObject({ answerId })
    expect(platform.logger.records.filter((record) => record.level === "error")).toEqual([])
    platform.logger.assertNoContent(["okapi-word", "heron"])
  })

  test.each<[string, unknown]>([
    ["neither a question nor a meeting", {}],
    ["a meeting named by nothing", { meetingId: "" }],
    ["an empty question beside a meeting", { question: "", meetingId: "wombat-value" }],
    ["an answer to ask again with a question beside it", { again: "wombat-value", question: QUESTION }],
    ["an answer to ask again with a meeting beside it", { again: "wombat-value", meetingId: "wombat-value" }]
  ])("refuses %s with invalid_params", async (_shape, params) => {
    const { core, platform } = await ownTestCore({ devMethods: true })
    const peer = await greetedPeer(core.socketPath)

    const refusal = JSON_RPC_ERROR_RESPONSE_SCHEMA.parse(await peer.request(7, "answer.ask", params))

    expect(refusal.error.data.code).toBe("invalid_params")
    expect(refusal.error.message).toMatch(/^answer\.ask params are invalid: /)
    expect(JSON.stringify(refusal)).not.toMatch(/wombat/)
    platform.logger.assertNoContent(["wombat-value"])
  })
})

describe("calendar.events, called on a core over its socket", () => {
  test("gives no cue, no match and nothing to choose while both of the calendar's switches are off, a meeting in session or not", async () => {
    const { client } = await ownTestCore()
    const nothing = { cue: null, match: null, candidates: [] }

    expect(await client.call("calendar.events", {})).toEqual(nothing)
    await client.call("session.start", { source: "transcript" })
    expect(await client.call("calendar.events", {})).toEqual(nothing)
  })
})

describe("dev.checkLine, called on a core over its socket with the valid call above", () => {
  test("is answered by a core that holds no key: the line is dropped for what it cites, with the id of the one chunk that was packed", async () => {
    const { client, providers, loaded } = await loadedCore()

    const answer = await client.call("dev.checkLine", VALID_PARAMS["dev.checkLine"](loaded))

    expect(answer).toEqual({ outcome: "dropped", check: "citation", chunks: [expect.any(String)] })
    const [chunkId = "none"] = answer.chunks
    expect(await client.call("search.open", { chunkId })).toMatchObject({ source: "linear", spans: [{ objectId: "issue:ENG-101" }] })
    expect([providers.openai.requests, providers.anthropic.requests]).toEqual([[], []])
  })
})

describe("the protocol's development methods", () => {
  test("are only the ones this file expects, so a new one cannot slip past it unseen", () => {
    expect(DEV_METHODS).toEqual([
      "dev.seed",
      "dev.embedQuestion",
      "dev.checkLine",
      "dev.extractUnit",
      "dev.judgeDecisions",
      "dev.listUnits",
      "dev.packEvidence",
      "dev.rankEvidence",
      "dev.deepAnswer",
      "dev.answerCalls"
    ])
  })
})

describe.each(DEV_METHODS)("%s, called on a core that does not serve the development methods", (method) => {
  test("is answered exactly as a method the protocol does not have, whatever its params", async () => {
    const { core, platform } = await ownTestCore()
    const peer = await greetedPeer(core.socketPath)
    const unknown = await peer.request(7, "quokka.method", { numbatKey: "wombat-value" })
    const nothing = { chunkId: "none", meetingId: "none", answerId: "none", accountId: "none", sweepHeldAt: "none" }

    expect(await peer.request(7, method, VALID_PARAMS[method](nothing))).toEqual(unknown)
    expect(await peer.request(7, method, { numbatKey: "wombat-value" })).toEqual(unknown)
    expect(JSON_RPC_ERROR_RESPONSE_SCHEMA.parse(unknown).error.data.code).toBe("method_not_found")
    expect(platform.logger.records.filter((record) => record.scope === "ingest")).toEqual([])
  })
})
