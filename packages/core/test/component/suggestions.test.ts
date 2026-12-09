import { type EventName, EVENTS, NO_QUESTION_HEARD, SUGGESTION_STATE_SCHEMA } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { meetingCandidates, meetingChips, openDatabase, type ChipRecord, type Db } from "../../src/store/index"
import { confirming, isLineCheck, type EmbedStep, type ReplyStep, type TestCore } from "../../src/testing/index"
import { clockAfter, ownTestCore, SMALL_WORKSPACE } from "../server/support"

const KEY = "made-up-openai-key-0123456789"
const CHUNKS = 34
// What the default embedding model costs for 250 million tokens, at two cents a million: the cap's five dollars exactly.
const FIVE_DOLLARS_OF_TOKENS = 250_000_000
// The sample workspace's own question about the owner, as the other side asks it.
const QUESTION = "Who owns the billing migration now?"
// Questions of three topics: each names the project, the last two a person of the workspace beside it.
const THREE_TOPICS = [QUESTION, "Who works with Theo on the billing migration now?", "Who works with Ines on the billing migration now?"]
const ASK_OWNER = JSON.stringify({ verdict: "ask", kind: "owner" })
// A plain question on one ticket's state, and the line the core composes of the ticket's record for it, with no model asked.
const STATUS_QUESTION = "What is the status of ENG-101?"
const STATUS_LINE = "ENG-101 is In Review (since 2026-11-03; was In Progress)"
const ASK_STATUS = JSON.stringify({ verdict: "ask", kind: "status" })
// What the workspace's kick-off message says of the owner, and the line an answer makes of it, which a check can confirm.
const KICK_OFF = "Maya is leading it"
const HEADLINE = "Maya is leading the billing migration"
const LOOKING = "Let me look that up."
// What a client would hear of an answer or of a chip.
const HEARD: EventName[] = ["answer.state", "answer.citations", "answer.line", "answer.check", "answer.done", "suggestion.state"]

/** An event the test's connection heard, and when, on the core's monotonic clock. */
interface Heard {
  name: EventName
  params: unknown
  at: number
}

type ChipsCore = TestCore & { db: Db; heard: Heard[] }

/**
 * A whole core that has loaded the sample workspace, holds an OpenAI key and has chips on, with a connection of the test's own
 * to its database. `heard` is every answer event and chip its client was told of. Its log is checked for what was said.
 */
async function chipsCore({ firstEmbedding }: { firstEmbedding?: EmbedStep } = {}): Promise<ChipsCore> {
  const secrets = memorySecrets({ "openai.apiKey": KEY })
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
  const { client, core, platform, providers } = testCore
  // The seed's embedding is the stand-in's first: the cap counts what it reports as work Kuroko started by itself.
  if (firstEmbedding !== undefined) providers.openai.embedReply([firstEmbedding])
  await client.call("dev.seed", { path: SMALL_WORKSPACE })
  await client.call("settings.set", { changes: { "meeting.suggestions": "chips" } })
  const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
  onTestFinished(() => db.close())
  onTestFinished(() => platform.logger.assertNoContent([QUESTION, KICK_OFF, HEADLINE, LOOKING, "Maya"]))
  const heard: Heard[] = []
  for (const name of HEARD) client.on(name, (params) => void heard.push({ name, params, at: platform.clock.monotonic() }))
  await client.subscribe(HEARD)
  return { ...testCore, db, heard }
}

/**
 * Has the stand-in reply by what each request asks: the classifier that the line asks who owns something, the answer model as
 * `answer` says. A line's check is answered as the test scripts it, and NOT_STATED unless it does.
 */
function replying({ providers }: ChipsCore, answer: (request: LlmRequest) => ReplyStep[], classifier: ReplyStep[] = [ASK_OWNER]): void {
  providers.openai.replyAlways((request) => (request.jsonSchema?.name === "question_verdict" ? classifier : answer(request)))
}

/** A reply that repeats what the kick-off said of the owner, in one line that cites the excerpt that says it. */
function kickOffReply(request: LlmRequest): ReplyStep[] {
  return [`${HEADLINE} [E${excerptHolding(request, KICK_OFF)}]\n`]
}

/** A reply in two lines that each cite the kick-off's excerpt: the headline, then what the kick-off says itself. */
function twoLineReply(request: LlmRequest): ReplyStep[] {
  const excerpt = excerptHolding(request, KICK_OFF)
  return [`${HEADLINE} [E${excerpt}]\n`, `${KICK_OFF} [E${excerpt}]\n`]
}

/** The number of the excerpt of a request that holds these words. */
function excerptHolding(request: LlmRequest, words: string): number {
  let excerpt: string | undefined
  for (const line of request.messages[0]?.text.split("\n") ?? []) {
    excerpt = /^\[E(\d+)\]/.exec(line)?.[1] ?? excerpt
    if (excerpt !== undefined && line.includes(words)) return Number(excerpt)
  }
  throw new Error("the evidence holds no excerpt that says so")
}

/** Starts a meeting the test's connection feeds, in which the other side asks the question and its turn ends; the session stays live. */
async function theyAsk({ client, platform }: ChipsCore, question = QUESTION): Promise<{ meetingId: string; turnEndAt: number }> {
  const { meetingId } = await client.call("session.start", { source: "transcript" })
  await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: question, startMs: 100, endMs: 1_900 })
  await client.call("session.transcriptEvent", { kind: "turnEnd", channel: "system", text: "", startMs: 1_900, endMs: 1_900 })
  return { meetingId, turnEndAt: platform.clock.monotonic() }
}

/** Asks the core how it is until `done` says so: each answer it gives lets its work go on. The clock does not move. */
async function until({ client }: ChipsCore, done: () => boolean): Promise<void> {
  for (let calls = 0; calls < 200; calls++) {
    if (done()) return
    await client.call("health", {})
  }
  throw new Error("what the test waits for did not come about")
}

/** Asks the core how it is until every chunk of the workspace has its vector: their embedding is metered only as its call ends. */
async function allEmbedded({ client }: ChipsCore): Promise<void> {
  for (let calls = 0; calls < 300; calls++) {
    if ((await client.call("health", {})).vectors.embedded === CHUNKS) return
  }
  throw new Error(`the workspace's ${CHUNKS} chunks did not all get their vectors`)
}

/** Moves the core's clock to `ms` on the monotonic clock, letting what was under way go on first and what falls due go on after. */
async function reach({ client, platform }: ChipsCore, ms: number): Promise<void> {
  await client.call("health", {})
  platform.clock.advance(ms - platform.clock.monotonic())
  await client.call("health", {})
}

/** The requests that asked the answer model for an answer: neither the classifier's nor a line's check. */
function answerRequests({ providers }: ChipsCore): LlmRequest[] {
  return providers.openai.requests.filter((request) => request.jsonSchema?.name !== "question_verdict" && !isLineCheck(request))
}

/** The requests that offered the model tools: each a turn of a deeper search. */
function deepTurns({ providers }: ChipsCore): LlmRequest[] {
  return providers.openai.requests.filter((request) => request.tools !== undefined)
}

/** How many times the classifier was asked whether a line asks something. */
function verdictRequests({ providers }: ChipsCore): number {
  return providers.openai.requests.filter((request) => request.jsonSchema?.name === "question_verdict").length
}

/** The answers the core stores, prepared or asked, with how far each has gone. */
function answersStored({ db }: ChipsCore): { id: string; state: string; trigger: string; shownAt: string | null }[] {
  return db.all("SELECT id, state, trigger, shown_at AS shownAt FROM answer ORDER BY asked_at, id")
}

/** How an answer ended as the core stores it, and when a deeper search started for it: null where none did. */
function endingStored(
  { db }: ChipsCore,
  answerId: string
): { state: string; reason: string | null; followUpAt: string | null } | undefined {
  return db.get("SELECT state, reason, follow_up_at AS followUpAt FROM answer WHERE id = ?", answerId)
}

/** The one answer the core stores, once it has ended. */
async function endedAnswer(chips: ChipsCore): Promise<string> {
  await until(chips, () => answersStored(chips).some(({ state }) => state !== "running"))
  const [answer] = answersStored(chips)
  if (answer === undefined) throw new Error("the core stores no answer")
  return answer.id
}

/** What the connection heard of an answer, by the name of each event, in order. */
function toldOf({ heard }: ChipsCore, answerId: string): EventName[] {
  return heard.filter(({ name, params }) => name !== "suggestion.state" && namesAnswer(params, answerId)).map(({ name }) => name)
}

/** The stages of an answer the connection was told of, in order. */
function statesTold({ heard }: ChipsCore, answerId: string): string[] {
  return heard.flatMap(({ name, params }) =>
    name === "answer.state" && namesAnswer(params, answerId) ? [EVENTS["answer.state"].params.parse(params).state] : []
  )
}

function namesAnswer(params: unknown, answerId: string): boolean {
  return typeof params === "object" && params !== null && "answerId" in params && params.answerId === answerId
}

/** The chips the connection was told of, each with when. */
function chipsHeard({ heard }: ChipsCore): { at: number; params: unknown }[] {
  return heard.filter(({ name }) => name === "suggestion.state").map(({ at, params }) => ({ at, params }))
}

/** The answer of the chip the connection was told of last. */
function offered(chips: ChipsCore): string {
  const { chip } = SUGGESTION_STATE_SCHEMA.parse(chipsHeard(chips).at(-1)?.params)
  if (chip === null) throw new Error("no chip is showing")
  return chip.answerId
}

/** The highest number the meter gave a model call so far: the rows written after it have higher ones. */
function lastCallRow({ db }: ChipsCore): number {
  return db.get<{ rowid: number }>("SELECT coalesce(max(rowid), 0) AS rowid FROM model_call")?.rowid ?? 0
}

/** The model calls the meter kept after the one numbered `rowid`, with who each was for and what it was made for. */
function callsAfter({ db }: ChipsCore, rowid: number): { role: string; budget: string; purposeRef: string | null }[] {
  return db.all("SELECT role, budget, purpose_ref AS purposeRef FROM model_call WHERE rowid > ? ORDER BY rowid", rowid)
}

/** The role and the class of each call of these that was made for this purpose, sorted: calls can end in any order. */
function callsFor(calls: ReturnType<typeof callsAfter>, purposeRef: string | null): string[] {
  return calls
    .filter((call) => call.purposeRef === purposeRef)
    .map(({ role, budget }) => `${role} ${budget}`)
    .sort()
}

/** How many embeddings of a question the stand-in was sent: a chunk is embedded as a document. */
function queriesEmbedded({ providers }: ChipsCore): number {
  return providers.openai.embedRequests.filter(({ purpose }) => purpose === "query").length
}

/** The id of the meeting's one candidate: what the classifier was asked for. */
function candidateIn({ db }: ChipsCore, meetingId: string): string {
  const [record] = meetingChips(db, meetingId)
  if (record === undefined) throw new Error("the meeting holds no candidate")
  return record.candidateId
}

/** The one record of the meeting's candidates, as far as what came of its chip goes. */
function chipRecord({ db }: ChipsCore, meetingId: string): Omit<ChipRecord, "candidateId"> | undefined {
  const [record] = meetingChips(db, meetingId)
  if (record === undefined) return undefined
  const { candidateId: _candidateId, ...chip } = record
  return chip
}

describe("a whole core with chips on and the sample workspace", () => {
  test("offers a chip for the other side's question once its answer's first line is confirmed, and tells nothing of the answer nor lets it be read until the chip is opened", async () => {
    const chips = await chipsCore()
    const { client, providers } = chips
    replying(chips, kickOffReply)
    providers.openai.checkReplyAlways(confirming)

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => chipsHeard(chips).length > 0)
    const answerId = await endedAnswer(chips)
    const heardBefore = [...chips.heard]
    const readBefore = client.call("answer.get", { answerId })
    await expect(readBefore).rejects.toMatchObject({ code: "not_found" })
    await client.call("suggestion.open", { answerId })
    const read = await client.call("answer.get", { answerId })

    const chip = { chip: { answerId, meetingId, heard: QUESTION }, paused: false }
    expect(heardBefore.map(({ name, params }) => ({ name, params }))).toEqual([{ name: "suggestion.state", params: chip }])
    expect(toldOf(chips, answerId)).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.state",
      "answer.check",
      "answer.done"
    ])
    expect(chipsHeard(chips).map(({ params }) => params)).toEqual([chip, { chip: null, paused: false }])
    expect(read).toMatchObject({ answerId, question: QUESTION, state: "cited", lines: [{ n: 1, text: HEADLINE, confirmed: true }] })
    expect(answersStored(chips)).toEqual([{ id: answerId, state: "cited", trigger: "suggested", shownAt: expect.any(String) }])
    expect(chipRecord(chips, meetingId)).toEqual({ answerId, chip: "opened", chipMs: 0 })
  })

  test("offers a chip for the status of a ticket from its record with no answer model asked, and tells its four events in order once it is opened", async () => {
    const chips = await chipsCore()
    const { client, providers } = chips
    replying(chips, () => [{ fail: new Error("no answer model may be asked") }], [ASK_STATUS])
    const before = { requests: providers.openai.requests.length, queries: queriesEmbedded(chips) }

    const { meetingId } = await theyAsk(chips, STATUS_QUESTION)
    await until(chips, () => chipsHeard(chips).length > 0)
    const answerId = offered(chips)
    const sent = providers.openai.requests.slice(before.requests).map((request) => request.jsonSchema?.name)
    const queries = queriesEmbedded(chips) - before.queries
    const toldBefore = toldOf(chips, answerId)
    await client.call("suggestion.open", { answerId })
    const read = await client.call("answer.get", { answerId })

    expect({ sent, queries, toldBefore }).toEqual({ sent: ["question_verdict"], queries: 0, toldBefore: [] })
    expect(toldOf(chips, answerId)).toEqual(["answer.state", "answer.citations", "answer.line", "answer.done"])
    expect(chips.heard.find(({ name, params }) => name === "answer.line" && namesAnswer(params, answerId))?.params).toEqual({
      answerId,
      line: {
        n: 1,
        kind: "headline",
        text: STATUS_LINE,
        citations: [1],
        screenOnly: false,
        state: "confirmed",
        reason: "record",
        confirmed: true
      }
    })
    expect(read).toMatchObject({ answerId, question: STATUS_QUESTION, state: "cited" })
    expect(chipRecord(chips, meetingId)).toEqual({ answerId, chip: "opened", chipMs: 0 })
  })

  test("offers no chip when the check does not confirm the first line, and erases the answer unshown once the meeting is finished, asking for the log file to be emptied", async () => {
    const chips = await chipsCore()
    const { client, db } = chips
    replying(chips, kickOffReply)

    const { meetingId } = await theyAsk(chips)
    const answerId = await endedAnswer(chips)
    const recorded = chipRecord(chips, meetingId)
    await client.call("session.finish", {})

    expect(recorded).toEqual({ answerId, chip: "not_confirmed", chipMs: null })
    expect(answersStored(chips)).toEqual([])
    expect(chipRecord(chips, meetingId)).toEqual({ answerId: null, chip: "not_confirmed", chipMs: null })
    expect(db.all("SELECT kind FROM job WHERE kind = 'truncate-log'")).toEqual([{ kind: "truncate-log" }])
    expect(chips.heard).toEqual([])
  })

  test("shows the prepared answer when Answer is pressed for the line it was prepared for, with one request to the answer model in all", async () => {
    const chips = await chipsCore()
    const { client, providers } = chips
    replying(chips, kickOffReply)
    providers.openai.checkReplyAlways(confirming)

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => chipsHeard(chips).length > 0)
    const [prepared] = answersStored(chips)
    const pressed = await client.call("answer.ask", { meetingId })
    await until(chips, () => toldOf(chips, pressed.answerId).includes("answer.done"))

    expect(pressed.answerId).toBe(prepared?.id)
    expect(answerRequests(chips)).toHaveLength(1)
    expect(toldOf(chips, pressed.answerId)).toEqual([
      "answer.state",
      "answer.state",
      "answer.citations",
      "answer.line",
      "answer.state",
      "answer.check",
      "answer.done"
    ])
    expect(chipsHeard(chips).map(({ params }) => params)).toEqual([
      { chip: { answerId: pressed.answerId, meetingId, heard: QUESTION }, paused: false },
      { chip: null, paused: false }
    ])
    expect(await client.call("answer.get", pressed)).toMatchObject({ question: QUESTION, state: "cited" })
    expect(chipRecord(chips, meetingId)).toEqual({ answerId: pressed.answerId, chip: "opened", chipMs: 0 })
  })

  test("shows no prepared answer for a press of Answer once its line is more than two minutes behind what the session heard: the press takes no line then", async () => {
    const chips = await chipsCore()
    const { client } = chips
    replying(chips, kickOffReply)

    const { meetingId } = await theyAsk(chips)
    const answerId = await endedAnswer(chips)
    // The user's words in progress, two minutes and a little after the other side's line ended at 1,900 ms: no line is stored.
    await client.call("session.transcriptEvent", {
      kind: "partial",
      channel: "microphone",
      text: LOOKING,
      startMs: 121_000,
      endMs: 121_901
    })
    const pressed = client.call("answer.ask", { meetingId })

    await expect(pressed).rejects.toMatchObject({ code: "invalid_params", messageKey: NO_QUESTION_HEARD })
    expect(answersStored(chips)).toEqual([{ id: answerId, state: "cited", trigger: "suggested", shownAt: null }])
    expect(answerRequests(chips)).toHaveLength(1)
    expect(chips.heard).toEqual([])
  })

  test("offers the chip 1,500 ms after a line of the user's told before the first line was confirmed, not 1,499, while the answer's request went out at the ask", async () => {
    const chips = await chipsCore()
    const { client, providers } = chips
    // The classifier takes half a second, and the answer model a second and a half more before its first line.
    replying(chips, (request) => [{ pauseMs: 1_500 }, ...kickOffReply(request)], [{ pauseMs: 500 }, ASK_OWNER])
    providers.openai.checkReplyAlways(confirming)

    // When the session told the user's line: from then, a chip waits for quiet.
    const userLineToldAt: number[] = []
    client.on("session.transcript", ({ channel, final }) => {
      if (channel === "microphone" && final) userLineToldAt.push(chips.platform.clock.monotonic())
    })
    await client.subscribe(["session.transcript"])

    const { meetingId, turnEndAt } = await theyAsk(chips)
    // The user speaks as the classifier is asked: words in progress are told at once, the line once the echo filter's second is up.
    await client.call("session.transcriptEvent", { kind: "partial", channel: "microphone", text: "Let me", startMs: 2_000, endMs: 2_400 })
    await client.call("session.transcriptEvent", { kind: "final", channel: "microphone", text: LOOKING, startMs: 2_000, endMs: 3_000 })
    await reach(chips, turnEndAt + 500)
    await until(chips, () => answerRequests(chips).length === 1)
    const requestedAt = chips.platform.clock.monotonic()
    await reach(chips, turnEndAt + 1_000)
    await reach(chips, turnEndAt + 2_000)
    const answerId = await endedAnswer(chips)
    await reach(chips, turnEndAt + 2_499)
    const before = chipsHeard(chips)
    await reach(chips, turnEndAt + 2_500)

    expect(requestedAt).toBe(turnEndAt + 500)
    expect(userLineToldAt).toEqual([turnEndAt + 1_000])
    expect(before).toEqual([])
    expect(chipsHeard(chips)).toEqual([
      { at: turnEndAt + 2_500, params: { chip: { answerId, meetingId, heard: QUESTION }, paused: false } }
    ])
  })

  test("lets a prepared answer go at its candidate's deadline, 8,000 ms after the turn's end: it ends cancelled and is told to nobody, and its record is not_ready", async () => {
    const chips = await chipsCore()
    const { platform } = chips
    replying(chips, () => [{ pauseMs: 60_000 }])

    const { meetingId, turnEndAt } = await theyAsk(chips)
    await until(chips, () => answerRequests(chips).length === 1)
    await reach(chips, turnEndAt + 7_999)
    const before = { answers: answersStored(chips).map(({ state }) => state), record: chipRecord(chips, meetingId) }
    await reach(chips, turnEndAt + 8_000)
    const answerId = await endedAnswer(chips)

    expect(before).toEqual({ answers: ["running"], record: { answerId, chip: null, chipMs: null } })
    expect(answersStored(chips)).toEqual([{ id: answerId, state: "cancelled", trigger: "suggested", shownAt: null }])
    expect(platform.logger.records.filter(({ scope, event }) => scope === "answer" && event === "timing")).toMatchObject([
      { fields: { answerId, trigger: "suggested", outcome: "cancelled" } }
    ])
    expect(chipRecord(chips, meetingId)).toEqual({ answerId, chip: "not_ready", chipMs: null })
    expect(chips.heard).toEqual([])
  })

  test("lets a prepared answer go when the session pauses before its first line is confirmed, and records it ended", async () => {
    const chips = await chipsCore()
    const { client } = chips
    replying(chips, () => [{ pauseMs: 60_000 }])

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => answerRequests(chips).length === 1)
    await client.call("session.pause", {})
    const answerId = await endedAnswer(chips)

    expect(answersStored(chips)).toEqual([{ id: answerId, state: "cancelled", trigger: "suggested", shownAt: null }])
    expect(chipRecord(chips, meetingId)).toEqual({ answerId, chip: "ended", chipMs: null })
    expect(chips.heard).toEqual([])
  })

  test("erases a prepared answer with its meeting when the session is discarded, and tells nothing of it", async () => {
    const chips = await chipsCore()
    const { client, db } = chips
    replying(chips, () => [{ pauseMs: 60_000 }])

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => answerRequests(chips).length === 1)
    const prepared = answersStored(chips)
    await client.call("session.discard", {})
    await client.call("health", {})

    expect(prepared).toEqual([{ id: expect.any(String), state: "running", trigger: "suggested", shownAt: null }])
    expect(answersStored(chips)).toEqual([])
    expect(db.all("SELECT id FROM meeting WHERE id = ?", meetingId)).toEqual([])
    expect(meetingChips(db, meetingId)).toEqual([])
    expect(chips.heard).toEqual([])
  })

  test("lets go of the end of a pause as the core stops: three chips of three topics dismissed in a row, and nothing runs 600,000 ms after the stop", async () => {
    const chips = await chipsCore()
    const { client, platform, providers } = chips
    // A line that names nothing and cites the first excerpt, which the check confirms whatever the search brought.
    replying(chips, () => ["it is written there [E1]\n"])
    providers.openai.checkReplyAlways(confirming)
    const startedAt = platform.clock.monotonic()

    await client.call("session.start", { source: "transcript" })
    for (const [n, question] of THREE_TOPICS.entries()) {
      // A chip comes no sooner than 30,000 ms after the one before.
      await reach(chips, startedAt + n * 30_000)
      const endMs = n * 30_000 + 1_900
      await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: question, startMs: endMs - 1_800, endMs })
      await client.call("session.transcriptEvent", { kind: "turnEnd", channel: "system", text: "", startMs: endMs, endMs })
      await until(chips, () => chipsHeard(chips).length === 2 * n + 1)
      const { chip } = SUGGESTION_STATE_SCHEMA.parse(chipsHeard(chips).at(-1)?.params)
      if (chip !== null) await client.call("suggestion.dismiss", { answerId: chip.answerId })
    }
    const paused = chipsHeard(chips).map(({ params }) => SUGGESTION_STATE_SCHEMA.parse(params).paused)
    await chips.stop()

    expect(paused).toEqual([false, false, false, false, false, true])
    // Were the pause's end still set, it would read the settings of a store that is closed now.
    expect(() => platform.clock.advance(600_000)).not.toThrow()
    platform.logger.assertNoContent(THREE_TOPICS)
  })
})

describe("the cap on what Kuroko spends by itself, with chips on", () => {
  test("rations the other side's question once Kuroko has spent five dollars by itself in 24 hours, asking no model and preparing nothing, while Answer for that line still asks", async () => {
    const chips = await chipsCore({ firstEmbedding: { inputTokens: FIVE_DOLLARS_OF_TOKENS } })
    const { client, db, providers } = chips
    replying(chips, kickOffReply)
    providers.openai.checkReplyAlways(confirming)
    await allEmbedded(chips)
    const atTheCap = await client.call("usage.budget", {})

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => meetingCandidates(db, meetingId).length > 0)
    const held = { records: meetingCandidates(db, meetingId), requests: providers.openai.requests.length, answers: answersStored(chips) }
    const before = { rowid: lastCallRow(chips), queries: queriesEmbedded(chips) }
    const pressed = await client.call("answer.ask", { meetingId })
    await until(chips, () => toldOf(chips, pressed.answerId).includes("answer.done"))
    const since = callsAfter(chips, before.rowid)

    expect(atTheCap).toMatchObject({ unpromptedUsd: 5, paused: "over_cap" })
    expect(held).toEqual({
      records: [
        expect.objectContaining({ promptVersion: null, verdict: null, kind: null, outcome: "rationed", names: 0, classifyMs: null })
      ],
      requests: 0,
      answers: []
    })
    expect(answersStored(chips)).toEqual([{ id: pressed.answerId, state: "cited", trigger: "manual", shownAt: expect.any(String) }])
    expect(answerRequests(chips)).toHaveLength(1)
    // A line's check can end before the answer's stream does: what the answer called is compared whatever the order.
    const forTheAnswer = since.filter(({ purposeRef }) => purposeRef === pressed.answerId).map(({ role, budget }) => `${role} ${budget}`)
    expect(forTheAnswer.sort()).toEqual(["answer.fast asked", "classify asked"])
    expect(since.filter(({ role }) => role === "embed")).toEqual([{ role: "embed", budget: "asked", purposeRef: null }])
    expect(queriesEmbedded(chips) - before.queries).toBe(1)
    expect(chipsHeard(chips).filter(({ params }) => SUGGESTION_STATE_SCHEMA.parse(params).chip !== null)).toEqual([])
  })

  test("settles the other side's question capped once the classifier's own call brings what Kuroko spent by itself to five dollars, preparing nothing, while Answer for that line still asks", async () => {
    // $4.98 spent: the verdict's 250,000 input tokens, at the classify model's ten cents a million, take it past five dollars.
    const chips = await chipsCore({ firstEmbedding: { inputTokens: 249_000_000 } })
    const { client, providers } = chips
    replying(chips, kickOffReply, [ASK_OWNER, { end: { inputTokens: 250_000 } }])
    providers.openai.checkReplyAlways(confirming)
    await allEmbedded(chips)
    const underTheCap = await client.call("usage.budget", {})

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => (chipRecord(chips, meetingId)?.chip ?? null) !== null)
    const held = { chip: chipRecord(chips, meetingId), verdicts: verdictRequests(chips), answers: answerRequests(chips).length }
    const stored = answersStored(chips)
    const atTheCap = await client.call("usage.budget", {})
    const before = { rowid: lastCallRow(chips), queries: queriesEmbedded(chips) }
    const pressed = await client.call("answer.ask", { meetingId })
    await until(chips, () => toldOf(chips, pressed.answerId).includes("answer.done"))
    const since = callsAfter(chips, before.rowid)

    expect(underTheCap).toMatchObject({ unpromptedUsd: 4.98, paused: null })
    expect(held).toEqual({ chip: { answerId: null, chip: "capped", chipMs: null }, verdicts: 1, answers: 0 })
    expect(stored).toEqual([])
    expect(atTheCap).toMatchObject({ paused: "over_cap" })
    expect(answersStored(chips)).toEqual([{ id: pressed.answerId, state: "cited", trigger: "manual", shownAt: expect.any(String) }])
    expect(answerRequests(chips)).toHaveLength(1)
    const forTheAnswer = since.filter(({ purposeRef }) => purposeRef === pressed.answerId).map(({ role, budget }) => `${role} ${budget}`)
    expect(forTheAnswer.sort()).toEqual(["answer.fast asked", "classify asked"])
    expect(since.filter(({ role }) => role === "embed")).toEqual([{ role: "embed", budget: "asked", purposeRef: null }])
    expect(queriesEmbedded(chips) - before.queries).toBe(1)
    expect(chipsHeard(chips).filter(({ params }) => SUGGESTION_STATE_SCHEMA.parse(params).chip !== null)).toEqual([])
  })

  test("meters every call of a prepared answer as work Kuroko starts by itself, also once it is shown, and a question typed after it as asked", async () => {
    const chips = await chipsCore()
    const { client, platform, providers } = chips
    replying(chips, twoLineReply)
    // The second line's check ends only once the clock moves, which it does after the chip the first line's check brought is opened.
    providers.openai
      .checkReply(confirming)
      .checkReply((request) => [{ pauseMs: 500 }, ...confirming(request)])
      .checkReplyAlways(confirming)
    await allEmbedded(chips)
    const before = { rowid: lastCallRow(chips), queries: queriesEmbedded(chips) }

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => chipsHeard(chips).length > 0)
    const answerId = offered(chips)
    const atTheOpen = lastCallRow(chips)
    await client.call("suggestion.open", { answerId })
    await reach(chips, platform.clock.monotonic() + 500)
    await until(chips, () => toldOf(chips, answerId).includes("answer.done"))
    const since = callsAfter(chips, before.rowid)
    const queries = queriesEmbedded(chips) - before.queries
    const askedBefore = (await client.call("usage.budget", {})).askedUsd
    const beforeTyped = lastCallRow(chips)
    const typed = await client.call("answer.ask", { question: QUESTION })
    await until(chips, () => toldOf(chips, typed.answerId).includes("answer.done"))
    const sinceTyped = callsAfter(chips, beforeTyped)
    const askedAfter = (await client.call("usage.budget", {})).askedUsd

    const candidateId = candidateIn(chips, meetingId)
    expect(callsFor(since, candidateId)).toEqual(["classify unprompted"])
    expect(callsFor(since, answerId)).toEqual(["answer.fast unprompted", "classify unprompted", "classify unprompted"])
    // The question's embedding, and the meeting's line, which is embedded in the background once the clock moves.
    expect(new Set(callsFor(since, null))).toEqual(new Set(["embed unprompted"]))
    expect(since.filter(({ budget }) => budget === "asked")).toEqual([])
    expect(queries).toBe(1)
    const at = (role: string, purposeRef: string): number => since.findIndex((call) => call.role === role && call.purposeRef === purposeRef)
    expect(at("classify", candidateId)).toBeLessThan(at("answer.fast", answerId))
    expect(callsFor(callsAfter(chips, atTheOpen), answerId).filter((call) => call.startsWith("classify"))).toEqual(["classify unprompted"])
    expect(callsFor(sinceTyped, typed.answerId)).toEqual(["answer.fast asked", "classify asked", "classify asked"])
    expect(callsFor(sinceTyped, null).filter((call) => call !== "embed unprompted")).toEqual(["embed asked"])
    expect(askedBefore).toBe(0)
    expect(askedAfter).toBeGreaterThan(0)
  })
})

describe("no deeper search follows an answer prepared before anyone asked", () => {
  test("unshown: its first search ending as needing one ends the answer there", async () => {
    const chips = await chipsCore()
    replying(chips, () => ["NEEDS_DEEP\n"])

    const { meetingId } = await theyAsk(chips)
    const answerId = await endedAnswer(chips)

    expect(endingStored(chips, answerId)).toEqual({ state: "not_recorded", reason: "needs_deep_search", followUpAt: null })
    expect(answersStored(chips)).toEqual([{ id: answerId, state: "not_recorded", trigger: "suggested", shownAt: null }])
    expect(answerRequests(chips)).toHaveLength(1)
    expect(deepTurns(chips)).toEqual([])
    expect(chipRecord(chips, meetingId)).toEqual({ answerId, chip: "not_confirmed", chipMs: null })
    expect(chips.heard).toEqual([])
  })

  test("shown by a press of Answer before its first search ends: the same", async () => {
    const chips = await chipsCore()
    const { client } = chips
    replying(chips, () => [{ pauseMs: 1_000 }, "NEEDS_DEEP\n"])

    const { meetingId } = await theyAsk(chips)
    await until(chips, () => answerRequests(chips).length === 1)
    const requestedAt = chips.platform.clock.monotonic()
    const pressed = await client.call("answer.ask", { meetingId })
    const atThePress = answersStored(chips)
    await reach(chips, requestedAt + 1_000)
    await until(chips, () => toldOf(chips, pressed.answerId).includes("answer.done"))

    expect(atThePress).toEqual([{ id: pressed.answerId, state: "running", trigger: "suggested", shownAt: expect.any(String) }])
    expect(endingStored(chips, pressed.answerId)).toEqual({ state: "not_recorded", reason: "needs_deep_search", followUpAt: null })
    expect(chips.heard.find(({ name }) => name === "answer.done")?.params).toMatchObject({
      answerId: pressed.answerId,
      outcome: "not_recorded",
      reason: "needs_deep_search"
    })
    expect(answerRequests(chips)).toHaveLength(1)
    expect(deepTurns(chips)).toEqual([])
    // The stages of its first search, and none of a deeper search's.
    expect(statesTold(chips, pressed.answerId)).toEqual(["retrieving", "generating"])
  })
})
