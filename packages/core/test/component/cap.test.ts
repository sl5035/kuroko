import { describe, expect, onTestFinished, test } from "vitest"
import { ECHO_HOLD_MS } from "../../src/live/echo"
import { BUDGET_WINDOW_MS } from "../../src/models/budget"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { MEETING_REST_MS } from "../../src/server/scheduler"
import { openDatabase, type Db } from "../../src/store/index"
import { confirming, type ReplyStep, type TestCore } from "../../src/testing/index"
import { clockAfter, eventLoopTurn, excerptTitled, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const KEY = "made-up-openai-key-0123456789"
const CHUNKS = 34
// What the default embedding model costs for 250 million tokens, at two cents a million: the cap's five dollars exactly.
const FIVE_DOLLARS_OF_TOKENS = 250_000_000
const TICKET_TITLE = "ENG-101 Migrate billing to the new ledger service"
const STATUS_QUESTION = "What is the status of ENG-101, and why?"
const STATUS_HEADLINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
// What the stand-in says the reply used: a reply that reports nothing costs nothing, and the asked spending would stay at 0.
const USED = { inputTokens: 1_000, outputTokens: 50 }
// A made-up embedding model, which no catalog will ever price.
const NUMBAT = { provider: "openai", model: "made-up-numbat-embedding", dimensions: 512 } as const
// Every role on the core's own choice, and the reading for search on a made-up model that no catalog will ever price.
const DEFAULT_ROLES = { "answer.fast": null, "answer.deep": null, classify: null, extract: null }
const UNPRICED_EXTRACTION = { ...DEFAULT_ROLES, extract: { provider: "openai", model: "made-up-numbat-mini", effort: "none" } } as const
/** A whole core with the development methods and a key for OpenAI, its clock just after the small workspace's end. */
function cappedCore(): Promise<TestCore> {
  return ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets: memorySecrets({ "openai.apiKey": KEY }) })
}

/**
 * Lets the core's background work go on, a job each time its clock lets it, until `done` says so. The clock moves `restMs` at
 * each look, which is none unless a meeting's rest is in the way: that rest follows each job taken while a meeting is live.
 */
async function until({ platform }: TestCore, done: () => boolean | Promise<boolean>, restMs = 0): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (await done()) return
    platform.clock.advance(restMs)
    await eventLoopTurn()
  }
  throw new Error("what the test waits for did not come about")
}

/** A connection of the test's own to a core's database, opened the way the core opens its own. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** A reply that says how the ticket stands, in one line that cites the ticket, with what the reply used. */
function statusReply(request: LlmRequest): ReplyStep[] {
  return [`${STATUS_HEADLINE} [E${excerptTitled(request, TICKET_TITLE)}]\n`, { end: USED }]
}

/** The model of each embedding request of one purpose the stand-in was sent: chunks are embedded as documents, a question as a query. */
function embeddedFor({ providers }: TestCore, purpose: "document" | "query"): string[] {
  return providers.openai.embedRequests.filter((request) => request.purpose === purpose).map((request) => request.model)
}

/** The lines the scheduler logged as a hold of job kinds began and ended. */
function holds({ platform }: TestCore): object[] {
  return platform.logger.records.filter(({ scope, event }) => scope === "jobs" && (event === "held" || event === "hold_ended"))
}

/** Runs a kept meeting until the one line the other side said in it is a chunk that waits for its vector, and finishes it. */
async function oneChunkWaits(core: TestCore): Promise<void> {
  const { client, platform } = core
  await client.call("session.start", { title: "Quorum check", keep: true, source: "transcript" })
  await client.call("session.transcriptEvent", {
    kind: "final",
    channel: "system",
    text: "The okapi ledger moves on Thursday.",
    startMs: 0,
    endMs: 2_000
  })
  platform.clock.advance(ECHO_HOLD_MS)
  // The meeting is live: the background work rests after each job that stores or cuts its line.
  await until(core, async () => (await client.call("health", {})).vectors.waiting === 1, MEETING_REST_MS)
  await client.call("session.finish", {})
}

describe("the cap on what Kuroko spends by itself, on a whole core", () => {
  test("holds the embedding of a new chunk once the work it does by itself has cost five dollars, answers a question meanwhile, and embeds the chunk 24 hours after that spending began and not a millisecond sooner", async () => {
    const core = await cappedCore()
    const { client, platform, providers } = core
    const vectors = async (): Promise<object> => (await client.call("health", {})).vectors
    providers.openai.embedReply([{ inputTokens: FIVE_DOLLARS_OF_TOKENS }])
    // The cap counts a call from its start, and the clock does not move until the workspace's chunks have their vectors.
    const spentAt = platform.clock.now()
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(core, async () => (await client.call("health", {})).vectors.embedded === CHUNKS)
    const spent = ownConnection(core).all("SELECT at, budget, cost_usd AS costUsd FROM model_call WHERE role = 'embed'")
    const atTheCap = await client.call("usage.budget", {})

    await oneChunkWaits(core)
    const held = await client.call("health", {})

    providers.openai.reply(statusReply).checkReplyAlways(confirming)
    const queriesBefore = embeddedFor(core, "query").length
    const { answerId } = await client.call("answer.ask", { question: STATUS_QUESTION })
    await until(core, async () => (await client.call("answer.get", { answerId })).state !== "running")
    const answered = await client.call("answer.get", { answerId })
    const afterTheAnswer = await client.call("usage.budget", {})
    const waitingAfterTheAnswer = await vectors()

    platform.clock.advance(spentAt + BUDGET_WINDOW_MS - 1 - platform.clock.now())
    // Every other job that fell due over the day runs first, so that nothing but the held work is left to wake the queue: the
    // embedding of the meeting's chunk and the reading of its stretch for search.
    await until(core, async () => {
      const { jobs } = await client.call("health", {})
      return jobs.pending === 2 && jobs.running === 0
    })
    // The pass after the last of them rests on a timer of no length: it runs now, and finds the embedding still held.
    for (let turn = 0; turn < 3; turn++) {
      platform.clock.advance(0)
      await client.call("health", {})
    }
    const lastMillisecond = { vectors: await vectors(), paused: (await client.call("usage.budget", {})).paused }
    platform.clock.advance(1)
    await until(core, async () => (await client.call("health", {})).vectors.waiting === 0)
    const { jobs } = await client.call("health", {})

    expect(spent).toEqual([{ at: new Date(spentAt).toISOString(), budget: "unprompted", costUsd: 5 }])
    expect(atTheCap).toEqual({ capUsd: 5, unpromptedUsd: 5, unpricedCalls: 0, askedUsd: 0, speechUsd: 0, paused: "over_cap" })
    expect([held.vectors, held.jobs.failed]).toEqual([{ embedded: CHUNKS, waiting: 1 }, 0])
    expect(answered).toMatchObject({ state: "cited", lines: [{ text: STATUS_HEADLINE, state: "confirmed" }] })
    expect(embeddedFor(core, "query").length).toBe(queriesBefore + 1)
    expect(afterTheAnswer).toMatchObject({ unpromptedUsd: 5, paused: "over_cap" })
    expect(afterTheAnswer.askedUsd).toBeGreaterThan(0)
    expect(waitingAfterTheAnswer).toEqual({ embedded: CHUNKS, waiting: 1 })
    expect(lastMillisecond).toEqual({ vectors: { embedded: CHUNKS, waiting: 1 }, paused: "over_cap" })
    expect(await vectors()).toEqual({ embedded: CHUNKS + 1, waiting: 0 })
    expect((await client.call("usage.budget", {})).paused).toBeNull()
    expect(jobs.failed).toBe(0)
    // The hold was aimed at the moment the five dollars left the 24 hours, and ended there. It holds every kind of work that calls a
    // model unasked: the reading of the meeting's stretch for search waited beside the embedding.
    expect(holds(core)).toEqual([
      {
        level: "info",
        scope: "jobs",
        event: "held",
        fields: { kinds: "embed,note", until: new Date(spentAt + BUDGET_WINDOW_MS).toISOString() }
      },
      { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: "embed,note" } }
    ])
  })

  test("holds the embedding to the cap the user sets: raised past what the work cost, the cap is the one it answers, and the held chunk is embedded at once", async () => {
    const core = await cappedCore()
    const { client, platform, providers } = core
    providers.openai.embedReply([{ inputTokens: FIVE_DOLLARS_OF_TOKENS }])
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    await until(core, async () => (await client.call("health", {})).vectors.embedded === CHUNKS)
    await oneChunkWaits(core)
    // A rest the background work took after a job of the meeting is one no change cuts short: it ends first.
    platform.clock.advance(MEETING_REST_MS)
    const atTheCap = await client.call("usage.budget", {})

    // As `kuroko settings set cost.dailyCapUsd 10` sets it. The clock stands still from here: the change alone ends the hold.
    await client.call("settings.set", { changes: { "cost.dailyCapUsd": 10 } })
    const raised = await client.call("usage.budget", {})
    await until(core, async () => (await client.call("health", {})).vectors.waiting === 0)

    expect(atTheCap).toMatchObject({ capUsd: 5, unpromptedUsd: 5, paused: "over_cap" })
    // By then the chunk may have its vector, and what that cost counted beside the five dollars.
    expect(raised).toMatchObject({ capUsd: 10, paused: null })
    expect((await client.call("health", {})).vectors).toEqual({ embedded: CHUNKS + 1, waiting: 0 })
  })

  test("holds the embedding of every chunk while the embedding model in use has no price, and lets it go once Default is chosen", async () => {
    const core = await cappedCore()
    const { client, platform } = core
    await client.call("settings.set", { changes: { "models.embedding": NUMBAT } })
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    // Five minutes pass, a second at each turn: a hold for want of a price has no end of its own, so no time may end it.
    for (let turn = 0; turn < 300; turn++) {
      platform.clock.advance(1_000)
      await eventLoopTurn()
      await client.call("health", {})
    }
    const held = await client.call("health", {})
    const documentsWhileHeld = embeddedFor(core, "document")
    const pausedWhileHeld = (await client.call("usage.budget", {})).paused
    const holdsWhileHeld = holds(core)
    await client.call("settings.set", { changes: { "models.embedding": null } })
    await until(core, async () => (await client.call("health", {})).vectors.embedded === CHUNKS)

    expect([held.vectors, held.jobs.failed]).toEqual([{ embedded: 0, waiting: CHUNKS }, 0])
    expect(documentsWhileHeld).toEqual([])
    expect(pausedWhileHeld).toBe("unpriced_model")
    expect(holdsWhileHeld).toEqual([{ level: "info", scope: "jobs", event: "held", fields: { kinds: "embed", until: null } }])
    expect(embeddedFor(core, "document")).toEqual(["text-embedding-3-small"])
    expect((await client.call("usage.budget", {})).paused).toBeNull()
    expect(holds(core)).toEqual([...holdsWhileHeld, { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: "embed" } }])
  })
})

describe("the cap on the reading for search, on a whole core that reads a loaded workspace", () => {
  test("holds every reading while the extraction model in use has no price, embeds meanwhile, and reads once Default is chosen", async () => {
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const core = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets, readLoadedWorkspaces: true })
    const { client, platform, providers } = core
    await client.call("settings.set", { changes: { "models.roles": UNPRICED_EXTRACTION } })
    await client.call("dev.seed", { path: SMALL_WORKSPACE })

    // Five minutes pass, a second at each turn: a hold for want of a price has no end of its own, so no time may end it.
    for (let turn = 0; turn < 300; turn++) {
      platform.clock.advance(1_000)
      await eventLoopTurn()
      await client.call("health", {})
    }
    const held = await client.call("health", {})
    const readWhileHeld = providers.openai.noteRequests.length
    const pausedWhileHeld = (await client.call("usage.budget", {})).paused
    const holdsWhileHeld = holds(core)
    await client.call("settings.set", { changes: { "models.roles": DEFAULT_ROLES } })
    await until(core, async () => (await client.call("health", {})).notes.waiting === 0)

    expect([held.vectors, held.jobs.failed]).toEqual([{ embedded: CHUNKS, waiting: 0 }, 0])
    expect(held.notes.waiting).toBeGreaterThan(0)
    expect(readWhileHeld).toBe(0)
    // What Usage says is held is the embedding's, which is not.
    expect(pausedWhileHeld).toBeNull()
    expect(holdsWhileHeld).toEqual([{ level: "info", scope: "jobs", event: "held", fields: { kinds: "note", until: null } }])
    expect(providers.openai.noteRequests.length).toBeGreaterThan(0)
    expect(new Set(providers.openai.noteRequests.map(({ model }) => model))).toEqual(new Set(["gpt-6-luna"]))
    expect(holds(core)).toEqual([...holdsWhileHeld, { level: "info", scope: "jobs", event: "hold_ended", fields: { kinds: "note" } }])
  })
})
