import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { EventParams } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { roundNote } from "../../src/answer/prompts/slow"
import type { SourceEvent } from "../../src/connectors/contract"
import { CATALOG } from "../../src/models/catalog"
import { keyNameOf } from "../../src/models/config"
import type { LlmRequest, LlmToolCall, LlmToolRound } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { openDatabase, type Db } from "../../src/store/index"
import { confirming, type ReplyStep, type TestCore } from "../../src/testing/index"
import { message, removal } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, ownTestCore, recordTitled, SMALL_WORKSPACE } from "../server/support"

type AnswerEventName = (typeof ANSWER_EVENTS)[number]
type Heard = { [E in AnswerEventName]: { name: E; params: EventParams<E> } }[AnswerEventName]
type FollowingCore = Awaited<ReturnType<typeof followingCore>>

const ANSWER_EVENTS = ["answer.state", "answer.step", "answer.line", "answer.check", "answer.citations", "answer.done"] as const
const KEY = "made-up-openai-key-0123456789"
const CHUNKS = 34
// Its words are in the workspace and its answer is not, and it names no issue: no record answers it, and only a model can
// say that the chunks the search finds do not.
const QUESTION = "What is the budget for the billing migration?"
// The fast path's model finds that the first search's excerpts do not answer, and that a deeper search might.
const NEEDS_DEEP: ReplyStep[] = ["NEEDS_DEEP\n"]
const NOT_RECORDED: ReplyStep[] = ["NOT_RECORDED\n"]
// Words that each find chunks that neither the first search nor the words before them showed: no round before the last is
// the last for want of something new.
const LUNCH_WORDS = "team lunch"
const RETRIES_WORDS = "webhook retries"
const EXPORT_WORDS = "invoice PDF export"
const PLANNING_WORDS = "quarterly planning day"
// The ticket the first search sends the record of, which a read shows the chunks of: its title is that of its own chunk.
const TICKET_TITLE = "ENG-101 Migrate billing to the new ledger service"
// The chat message that the lunch's words find first, in the team's channel, and the title of the chunk it begins.
const LUNCH_MESSAGE = "message:C02/1791372600.000000"
const LUNCH_TITLE = "#billing-team, 2026-10-07 11:30"
// What that message says, which a line of a deeper search's answer can repeat and cite.
const LUNCH_SAID = "Team lunch is on Friday"
// A question whose first search shows no excerpt cut from the pull request below or titled after it, nor any of the thread's.
const LUNCH_QUESTION = "When is the team lunch?"
// A pull request whose comments' chunks are titled after it, while each is cut from the comment alone, and words that its
// comments of one day hold.
const PULL_REQUEST = "pull_request:tallybrook/ledger-service#214"
const PULL_REQUEST_TITLE = "Add the ledger write path"
const COMMENT_WORDS = "idempotency key"
const COMMENTED_ON = "2026-10-29"
// A thread of a first message and twelve long replies, cut into six chunks that are all titled with the first message's words.
// Only a late reply holds the words a search finds it by.
const THREAD_ROOT = "message:C-launch/root"
const THREAD_TITLE = "#launch: The vault seal rotation moves to the quokka plan."
const LATE_REPLY_WORDS = "wombat checkpoint"
const LONG_THREAD_CHUNKS = 6
const LONG_THREAD = [
  message(THREAD_ROOT, { createdAt: "2026-11-04T10:00:00.000Z", text: "The vault seal rotation moves to the quokka plan." }),
  ...Array.from({ length: 12 }, (_, i) =>
    message(`message:C-launch/reply-${i}`, {
      createdAt: `2026-11-04T10:${String(i + 1).padStart(2, "0")}:00.000Z`,
      parentId: THREAD_ROOT,
      text: `${i === 6 ? `The ${LATE_REPLY_WORDS} moves. ` : ""}${"Reply words. ".repeat(40)}`
    })
  )
]

/**
 * A whole core that holds a key and has loaded a workspace, every chunk of it embedded, with the scripted stand-in as its
 * models. `heard` is every answer event its connection was told of.
 */
async function followingCore(workspace: string = SMALL_WORKSPACE) {
  const core = await coreHolding({ "openai.apiKey": KEY }, workspace)
  await until(core, async () => (await core.client.call("health", {})).vectors.embedded === CHUNKS)
  return core
}

/**
 * A whole core that holds these keys and has loaded a workspace, with the scripted stand-ins as its models (`llm` is OpenAI's).
 * `heard` is every answer event its connection was told of.
 */
async function coreHolding(keys: Record<string, string>, workspace: string = SMALL_WORKSPACE) {
  const testCore = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets: memorySecrets(keys) })
  const heard: Heard[] = []
  for (const name of ANSWER_EVENTS) testCore.client.on(name, (params) => void heard.push({ name, params } as Heard))
  await testCore.client.subscribe([...ANSWER_EVENTS])
  await testCore.client.call("dev.seed", { path: workspace })
  return { ...testCore, llm: testCore.providers.openai, heard }
}

/** Lets the core's work go on, a turn of the event loop at a time with time standing still, until `done` says so. */
async function until({ platform }: TestCore, done: () => boolean | Promise<boolean>): Promise<void> {
  for (let turns = 0; turns < 500; turns++) {
    if (await done()) return
    platform.clock.advance(0)
    await eventLoopTurn()
  }
  throw new Error("what the test waits for did not come about")
}

/** Types the question and returns the id of its answer, which is worked out afterwards. */
async function ask(core: FollowingCore): Promise<string> {
  const { answerId } = await core.client.call("answer.ask", { question: QUESTION })
  return answerId
}

/** How the answer ended, as its end was told; undefined while it has not ended. */
function doneOf(core: FollowingCore, answerId: string): EventParams<"answer.done"> | undefined {
  return core.heard.flatMap((event) => (event.name === "answer.done" && event.params.answerId === answerId ? [event.params] : [])).at(-1)
}

/** How the answer ended, once its end has been told. */
async function ended(core: FollowingCore, answerId: string): Promise<EventParams<"answer.done">> {
  await until(core, () => doneOf(core, answerId) !== undefined)
  const done = doneOf(core, answerId)
  if (done === undefined) throw new Error("the answer's end was not told")
  return done
}

/** Whether the answer still runs as its core has it, and how many turns of its deeper search the stand-in has been sent. */
async function standing(core: FollowingCore, answerId: string): Promise<{ state: string; turns: number }> {
  const { state } = await core.client.call("answer.get", { answerId })
  return { state, turns: deepTurns(core).length }
}

/** The stages of an answer its connection was told of, in order. */
function statesHeard(core: FollowingCore, answerId: string): string[] {
  return core.heard.flatMap((event) => (event.name === "answer.state" && event.params.answerId === answerId ? [event.params.state] : []))
}

/** The steps of a deeper search its connection was told of, in order. */
function stepsHeard(core: FollowingCore, answerId: string): EventParams<"answer.step">["step"][] {
  return core.heard.flatMap((event) => (event.name === "answer.step" && event.params.answerId === answerId ? [event.params.step] : []))
}

/** A search the deeper search's model asks for, of these words in every source and on every day. */
function searching(id: string, query: string): { call: LlmToolCall } {
  return { call: { id, name: "search", input: { query, sources: null, since: null, until: null } } }
}

/** A search the deeper search's model asks for, of these words in every source and on one day alone. */
function searchingOn(id: string, query: string, day: string): { call: LlmToolCall } {
  return { call: { id, name: "search", input: { query, sources: null, since: day, until: day } } }
}

/** A read the deeper search's model asks for, around the excerpt under this number. */
function reading(id: string, excerpt: number): { call: LlmToolCall } {
  return { call: { id, name: "read", input: { excerpt } } }
}

/**
 * Scripts a deeper search of two rounds that finds no answer: a search, with a read around the ticket's record, then another
 * search, each round showing what the first search did not.
 */
function twoRounds({ llm }: FollowingCore): void {
  llm
    .reply(NEEDS_DEEP)
    .reply((request) => [searching("call-1", LUNCH_WORDS), reading("call-2", recordTitled(request, TICKET_TITLE))])
    .reply([searching("call-3", RETRIES_WORDS)])
    .reply(NOT_RECORDED)
}

/** The turns of deeper searches the stand-in was sent, in order: the requests that offer its tools, its answer turns among them. */
function deepTurns({ llm }: FollowingCore): LlmRequest[] {
  return llm.requests.filter((request) => request.tools !== undefined)
}

/** The rounds of calls a turn of a deeper search went back to its model with. */
function roundsOf(request: LlmRequest | undefined): LlmToolRound[] {
  return request?.toolRounds ?? []
}

/** How many excerpts a round showed under new numbers: only a new excerpt's text, under its label line, goes back to the model. */
function freshIn(round: LlmToolRound): number {
  return round.results.flatMap(({ text }) => text.split("\n")).filter((line) => /^\[E\d+\] /.test(line)).length
}

/** The titles of the excerpts a text shows a model, by their label lines. */
function titlesIn(text: string): string[] {
  return [...text.matchAll(/^\[E\d+\] source: [^·]+ · title: (.+?) · date: /gm)].map(([, title]) => title ?? "")
}

/** The texts of each request for the vectors of words to search by, in order: the question's, then those of each round. */
function queriesEmbedded({ llm }: FollowingCore): string[][] {
  return llm.embedRequests.flatMap((request) => (request.purpose === "query" ? [[...request.texts]] : []))
}

/** A connection of the test's own to a core's database, opened the way the core opens its own. */
function ownConnection({ core, platform }: TestCore): Db {
  const db = openDatabase({ file: core.paths.dbFile, logger: platform.logger })
  onTestFinished(() => db.close())
  return db
}

/** The chunks the read record holds, in the order they were read. */
function reads(db: Db): string[] {
  return db.all<{ chunkId: string }>("SELECT chunk_id AS chunkId FROM read_audit ORDER BY seq").map(({ chunkId }) => chunkId)
}

/** How each turn of an answer's deeper search ended, as the meter keeps it, in the order they ended. */
function deepCalls(db: Db, answerId: string): unknown[] {
  return db.all(
    "SELECT outcome, error_code AS errorCode FROM model_call WHERE role = 'answer.deep' AND purpose_ref = ? ORDER BY rowid",
    answerId
  )
}

/** Every model call the meter keeps, in the order they ended. */
function everyCall(db: Db): unknown[] {
  return db.all("SELECT * FROM model_call ORDER BY rowid")
}

/** The highest number the meter gave a model call so far: the rows written after it have higher ones. */
function lastCallRow(db: Db): number {
  return db.get<{ rowid: number }>("SELECT coalesce(max(rowid), 0) AS rowid FROM model_call")?.rowid ?? 0
}

/** The model calls the meter kept after the one numbered `rowid`, with who each was for and what it was made for. */
function callsAfter(db: Db, rowid: number): { role: string; budget: string; purposeRef: string | null }[] {
  return db.all("SELECT role, budget, purpose_ref AS purposeRef FROM model_call WHERE rowid > ? ORDER BY rowid", rowid)
}

/** The role and the class of each call of these that was made for this purpose, sorted: calls can end in any order. */
function callsFor(calls: ReturnType<typeof callsAfter>, purposeRef: string | null): string[] {
  return calls
    .filter((call) => call.purposeRef === purposeRef)
    .map(({ role, budget }) => `${role} ${budget}`)
    .sort()
}

/** The fields of the answer's timing line. */
function timingOf(core: FollowingCore, answerId: string): Record<string, unknown> | undefined {
  return core.platform.logger.records.find(
    ({ scope, event, fields }) => scope === "answer" && event === "timing" && fields.answerId === answerId
  )?.fields
}

/** Every row of every table of the store, by table: those SQLite keeps for itself left out, and a virtual table by its own tables. */
function everyRow(db: Db): Map<string, unknown[]> {
  const tables = db.all<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name"
  )
  return new Map(tables.map(({ name }) => [name, db.all(`SELECT * FROM "${name}"`)]))
}

/** The events of one of a workspace's files, in the order it holds them. */
function eventsIn(workspace: string, file: string): SourceEvent[] {
  const lines = fs.readFileSync(path.join(workspace, file), "utf8").split("\n")
  return lines.filter((line) => line.trim() !== "").map((line) => JSON.parse(line) as SourceEvent)
}

/** Adds events to the end of one of a workspace's files, and has the core load the workspace again. */
async function appendTo(core: FollowingCore, workspace: string, file: string, events: readonly SourceEvent[]): Promise<void> {
  fs.appendFileSync(path.join(workspace, file), events.map((event) => `${JSON.stringify(event)}\n`).join(""))
  await core.client.call("dev.seed", { path: workspace })
}

/** The number of the excerpt whose text holds these words, among the results a turn's rounds brought back. */
function numberHolding(request: LlmRequest, words: string): number {
  const texts = roundsOf(request).flatMap((round) => round.results.map(({ text }) => text))
  const block = texts
    .flatMap((text) => text.split(/\n(?=\[E\d+\] )/))
    .find((excerpt) => excerpt.split("\n").slice(1).join("\n").includes(words))
  const n = /^\[E(\d+)\]/.exec(block ?? "")?.[1]
  if (n === undefined) throw new Error(`no excerpt a round brought back holds ${words}`)
  return Number(n)
}

/** The number of the excerpt with this title among the results a turn's rounds brought back. */
function numberTitled(request: LlmRequest, title: string): number {
  const texts = roundsOf(request).flatMap((round) => round.results.map(({ text }) => text))
  const label = texts.flatMap((text) => text.split("\n")).find((line) => /^\[E\d+\] /.test(line) && line.includes(`title: ${title} · `))
  const n = /^\[E(\d+)\]/.exec(label ?? "")?.[1]
  if (n === undefined) throw new Error(`no excerpt a round brought back is titled ${title}`)
  return Number(n)
}

/** Every list of answers the core says changed from now on, in the order it says them. */
async function answersChanged(core: FollowingCore): Promise<string[][]> {
  const changes: string[][] = []
  core.client.on("answers.changed", ({ answerIds }) => void changes.push(answerIds))
  await core.client.subscribe(["answers.changed"])
  return changes
}

/** The titles of every excerpt the answer's model was sent: those of its first search, and those its deeper search's calls showed. */
function titlesSent(core: FollowingCore): string[] {
  const shown = deepTurns(core).flatMap((request) =>
    roundsOf(request).flatMap((round) => round.results.flatMap(({ text }) => titlesIn(text)))
  )
  return titlesIn(core.llm.requests[0]?.messages[0]?.text ?? "").concat(shown)
}

describe("a deeper search on the small workspace, through a whole core", () => {
  test("runs three rounds of calls at most: the fourth turn is its answer, and a call that turn asks for all the same is never run", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    let asAfterThreeRounds: { reads: string[]; embedded: string[][] } | undefined
    core.llm
      .reply(NEEDS_DEEP)
      .reply([searching("call-1", LUNCH_WORDS)])
      .reply([searching("call-2", RETRIES_WORDS)])
      .reply([searching("call-3", EXPORT_WORDS)])
      .reply(() => {
        asAfterThreeRounds = { reads: reads(db), embedded: queriesEmbedded(core) }
        return [searching("call-4", PLANNING_WORDS)]
      })

    const answerId = await ask(core)
    const done = await ended(core, answerId)

    const turns = deepTurns(core)
    const rounds = roundsOf(turns[3])
    expect(turns.map((turn) => [turn.toolChoice ?? null, roundsOf(turn).length])).toEqual([
      [null, 0],
      [null, 1],
      [null, 2],
      ["none", 3]
    ])
    // Each round before the last showed what no round before it had, so that none of them was the last for want of it.
    expect(rounds.slice(0, 2).map((round) => freshIn(round) > 0)).toEqual([true, true])
    expect(rounds.map((round) => round.note)).toEqual([roundNote(QUESTION, 2), roundNote(QUESTION, 1), roundNote(QUESTION, 0)])
    expect(core.llm.requests).toHaveLength(5)
    expect({ reads: reads(db), embedded: queriesEmbedded(core) }).toEqual(asAfterThreeRounds)
    expect(queriesEmbedded(core)).toEqual([[QUESTION], [LUNCH_WORDS], [RETRIES_WORDS], [EXPORT_WORDS]])
    expect((await core.client.call("answer.get", { answerId })).trail.map(({ round, say }) => [round, say])).toEqual([
      [1, LUNCH_WORDS],
      [2, RETRIES_WORDS],
      [3, EXPORT_WORDS]
    ])
    expect(done).toMatchObject({ outcome: "not_recorded", reason: "limit_reached" })
    expect(timingOf(core, answerId)).toMatchObject({ rounds: 3, toolCalls: 3, refusedCalls: 1, lines: 0 })
  })

  test.each([
    [17_999, "offers calls again", undefined, 2],
    [18_000, "is its answer turn", "none", 0]
  ] as const)(
    "starts no round from 18,000 ms: with a first turn of %i ms before its calls, the turn after its round %s",
    async (pauseMs, _what, toolChoice, turnsLeft) => {
      const core = await followingCore()
      core.llm
        .reply(NEEDS_DEEP)
        .reply([{ pauseMs }, searching("call-1", LUNCH_WORDS)])
        .reply(NOT_RECORDED)
      const answerId = await ask(core)
      await until(core, () => deepTurns(core).length === 1)

      core.platform.clock.advance(pauseMs)
      const done = await ended(core, answerId)

      const [first, second] = deepTurns(core)
      const rounds = roundsOf(second)
      expect(rounds.map((round) => freshIn(round) > 0)).toEqual([true])
      expect(rounds.map((round) => round.note)).toEqual([roundNote(QUESTION, turnsLeft)])
      expect(second?.toolChoice).toBe(toolChoice)
      expect(second?.tools).toEqual(first?.tools)
      expect(deepTurns(core)).toHaveLength(2)
      expect(done).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    }
  )

  test("is cut at 40,000 ms by its own stop alone, its answer turn in flight: the answer says it reached its limit, and nothing goes out after", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    core.llm
      .reply(NEEDS_DEEP)
      .reply([{ pauseMs: 17_000 }, searching("call-1", LUNCH_WORDS)])
      .reply([{ pauseMs: 3_500 }, searching("call-2", RETRIES_WORDS)])
      .reply([{ pauseMs: 60_000 }, ...NOT_RECORDED])
    const answerId = await ask(core)
    await until(core, () => deepTurns(core).length === 1)
    core.platform.clock.advance(17_000)
    await until(core, () => deepTurns(core).length === 2)
    // The second turn's round runs 20,500 ms in, past the time for a new one: its answer turn is sent then, which the runner
    // would cut for its first word only 20,000 ms later.
    core.platform.clock.advance(3_500)
    await until(core, () => deepTurns(core).length === 3)

    core.platform.clock.advance(19_499)
    const before = { ...(await standing(core, answerId)), done: doneOf(core, answerId), calls: deepCalls(db, answerId) }
    core.platform.clock.advance(1)
    const done = await ended(core, answerId)
    const callsAtTheEnd = everyCall(db)
    const requestsAtTheEnd = core.llm.requests.length
    core.platform.clock.advance(80_000)
    await core.client.call("health", {})

    const ok = { outcome: "ok", errorCode: null }
    expect(before).toEqual({ state: "running", turns: 3, done: undefined, calls: [ok, ok] })
    expect(deepTurns(core)[2]?.toolChoice).toBe("none")
    expect(done).toMatchObject({ outcome: "not_recorded", reason: "limit_reached" })
    expect(deepCalls(db, answerId)).toEqual([ok, ok, { outcome: "cancelled", errorCode: null }])
    expect(callsAtTheEnd.at(-1)).toMatchObject({ role: "answer.deep", outcome: "cancelled" })
    expect(core.llm.requests).toHaveLength(requestsAtTheEnd)
    expect(everyCall(db)).toEqual(callsAtTheEnd)
    expect(timingOf(core, answerId)).toMatchObject({ rounds: 2, toolCalls: 2, followUpMs: 40_000 })
  })

  test("runs no call of a turn cut off for its length: nothing searched, read or told as a step, and the answer fails", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    let readByTheFastPath: string[] = []
    core.llm.reply(NEEDS_DEEP).reply(() => {
      readByTheFastPath = reads(db)
      return [searching("call-1", LUNCH_WORDS), searching("call-2", RETRIES_WORDS), { end: { stop: "length" } }]
    })

    const answerId = await ask(core)
    const done = await ended(core, answerId)

    expect(deepTurns(core)).toHaveLength(1)
    expect(queriesEmbedded(core)).toEqual([[QUESTION]])
    expect(readByTheFastPath).not.toEqual([])
    expect(reads(db)).toEqual(readByTheFastPath)
    expect(stepsHeard(core, answerId)).toEqual([])
    expect(done).toMatchObject({ outcome: "failed", error: "provider_error" })
    expect((await core.client.call("answer.get", { answerId })).trail).toEqual([])
  })

  test("loses its steps once an object one of its searches showed is deleted at its source, and names the answer once", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await followingCore(workspace)
    const db = ownConnection(core)
    core.llm
      .reply(NEEDS_DEEP)
      .reply([searching("call-1", LUNCH_WORDS)])
      .reply(NOT_RECORDED)
    const answerId = await ask(core)
    await ended(core, answerId)
    const before = await core.client.call("answer.get", { answerId })
    const changes: string[][] = []
    core.client.on("answers.changed", ({ answerIds }) => void changes.push(answerIds))
    await core.client.subscribe(["answers.changed"])
    const deleted = removal("tombstone", message(LUNCH_MESSAGE), "2026-11-06T00:00:00.000Z")

    fs.appendFileSync(path.join(workspace, "slack.jsonl"), `${JSON.stringify(deleted)}\n`)
    await core.client.call("dev.seed", { path: workspace })
    const after = await core.client.call("answer.get", { answerId })

    // The first search did not show the message: the deeper search's alone made it one of the answer's objects.
    expect(titlesIn(core.llm.requests[0]?.messages[0]?.text ?? "")).not.toContain(LUNCH_TITLE)
    expect(roundsOf(deepTurns(core)[1]).flatMap((round) => round.results.flatMap(({ text }) => titlesIn(text)))).toContain(LUNCH_TITLE)
    expect(before).toMatchObject({
      state: "not_recorded",
      reason: "model_said_so",
      trail: [{ round: 1, tool: "search", say: LUNCH_WORDS }]
    })
    expect(after).toMatchObject({ state: "not_recorded", reason: "model_said_so", lines: [], trail: [] })
    expect(changes).toEqual([[answerId]])
    expect(db.all("SELECT trail_json AS trail FROM answer WHERE id = ?", answerId)).toEqual([{ trail: null }])
  })

  // A comment's chunk is titled after the item it was made on, and is cut from the comment alone; every chunk of a thread is
  // titled with its first message's words, and from the fourth on no chunk a read reaches holds that message.
  describe("loses its steps once the object an excerpt it read around was titled after is deleted, though no excerpt was cut from it", () => {
    test("the item a comment was made on", async () => {
      const workspace = path.join(ownTempHome().home, "workspace")
      fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
      const core = await followingCore(workspace)
      const db = ownConnection(core)
      const changes = await answersChanged(core)
      const commentTitle = `Comment on #214 ${PULL_REQUEST_TITLE}`
      core.llm
        .reply(NEEDS_DEEP)
        .reply([searchingOn("call-1", COMMENT_WORDS, COMMENTED_ON)])
        .reply((request) => [reading("call-2", numberTitled(request, commentTitle))])
        .reply(NOT_RECORDED)
      const { answerId } = await core.client.call("answer.ask", { question: LUNCH_QUESTION })
      await ended(core, answerId)
      const before = await core.client.call("answer.get", { answerId })
      const [pullRequest] = eventsIn(workspace, "github.jsonl").filter(({ objectId }) => objectId === PULL_REQUEST)
      if (pullRequest === undefined) throw new Error("the workspace holds no such pull request")

      await appendTo(core, workspace, "github.jsonl", [removal("tombstone", pullRequest, "2026-11-06T00:00:00.000Z")])
      const after = await core.client.call("answer.get", { answerId })

      // Neither the first search nor a call showed an excerpt cut from the pull request: its title came to the model on its comments'.
      expect(titlesSent(core)).not.toContain(`#214 ${PULL_REQUEST_TITLE}`)
      expect(titlesSent(core)).toContain(commentTitle)
      expect(before.trail.map(({ tool, say }) => [tool, say])).toEqual([
        ["search", COMMENT_WORDS],
        ["read", commentTitle]
      ])
      expect(after).toMatchObject({ state: "not_recorded", reason: "model_said_so", lines: [], trail: [] })
      expect(changes).toEqual([[answerId]])
      expect(db.all("SELECT trail_json AS trail FROM answer WHERE id = ?", answerId)).toEqual([{ trail: null }])
    })

    test("a thread's first message, read around from the thread's fourth chunk", async () => {
      const workspace = path.join(ownTempHome().home, "workspace")
      fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
      const core = await followingCore(workspace)
      const db = ownConnection(core)
      await appendTo(core, workspace, "slack.jsonl", LONG_THREAD)
      await until(core, async () => (await core.client.call("health", {})).vectors.embedded === CHUNKS + LONG_THREAD_CHUNKS)
      const changes = await answersChanged(core)
      core.llm
        .reply(NEEDS_DEEP)
        .reply([searching("call-1", LATE_REPLY_WORDS)])
        .reply((request) => [reading("call-2", numberHolding(request, LATE_REPLY_WORDS))])
        .reply(NOT_RECORDED)
      const { answerId } = await core.client.call("answer.ask", { question: LUNCH_QUESTION })
      await ended(core, answerId)
      const before = await core.client.call("answer.get", { answerId })
      const chunks = db.all<{ id: string; ordinal: number; text: string }>(
        "SELECT id, ordinal, text FROM chunk WHERE unit_key = ? ORDER BY ordinal",
        `thread:${THREAD_ROOT}`
      )

      await appendTo(core, workspace, "slack.jsonl", [removal("tombstone", message(THREAD_ROOT), "2026-11-06T00:00:00.000Z")])
      const after = await core.client.call("answer.get", { answerId })

      // The search found a later reply, from the thread's fourth chunk on, and the read around it reached none of the first three.
      expect(chunks).toHaveLength(LONG_THREAD_CHUNKS)
      expect(chunks.find(({ text }) => text.includes(LATE_REPLY_WORDS))?.ordinal).toBeGreaterThanOrEqual(3)
      expect(reads(db)).not.toContain(chunks[0]?.id)
      expect(before.trail.map(({ tool, say }) => [tool, say])).toEqual([
        ["search", LATE_REPLY_WORDS],
        ["read", THREAD_TITLE]
      ])
      expect(after).toMatchObject({ state: "not_recorded", reason: "model_said_so", lines: [], trail: [] })
      expect(changes).toEqual([[answerId]])
      expect(db.all("SELECT trail_json AS trail FROM answer WHERE id = ?", answerId)).toEqual([{ trail: null }])
    })
  })

  test("keeps its steps where the item a comment was made on was deleted before it, and the comment's chunk was cut again as a bare comment", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    const core = await followingCore(workspace)
    const db = ownConnection(core)
    const github = eventsIn(workspace, "github.jsonl")
    const [pullRequest] = github.filter(({ objectId }) => objectId === PULL_REQUEST)
    const comments = github.filter(({ kind, payload }) => kind === "comment" && JSON.stringify(payload).includes(COMMENT_WORDS))
    if (pullRequest === undefined || comments.length === 0) throw new Error("the workspace holds no such pull request or comment")
    await appendTo(core, workspace, "github.jsonl", [removal("tombstone", pullRequest, "2026-11-06T00:00:00.000Z")])
    // A comment on a deleted item goes out of sight with it, and a later version of the comment is stored live.
    const later = "2026-11-06T01:00:00.000Z"
    await appendTo(
      core,
      workspace,
      "github.jsonl",
      comments.map((comment) => ({ ...comment, sourceVersion: later, occurredAt: later }))
    )
    await until(core, () => db.all("SELECT 1 FROM chunk WHERE unit_kind = 'comment' AND title = 'Comment'").length === comments.length)
    core.llm
      .reply(NEEDS_DEEP)
      .reply([searching("call-1", COMMENT_WORDS)])
      .reply((request) => [reading("call-2", numberTitled(request, "Comment"))])
      .reply(NOT_RECORDED)

    const { answerId } = await core.client.call("answer.ask", { question: LUNCH_QUESTION })
    await ended(core, answerId)
    const answer = await core.client.call("answer.get", { answerId })

    expect(answer.trail.map(({ tool, say }) => [tool, say])).toEqual([
      ["search", COMMENT_WORDS],
      ["read", "Comment"]
    ])
    expect(JSON.stringify(answer.trail)).not.toContain(PULL_REQUEST_TITLE)
    expect(db.all("SELECT object_id AS objectId FROM answer_object WHERE answer_id = ? AND object_id = ?", answerId, PULL_REQUEST)).toEqual(
      []
    )
    expect(db.all("SELECT trail_json IS NOT NULL AS kept FROM answer WHERE id = ?", answerId)).toEqual([{ kept: 1 }])
  })

  test("reaches no host but its provider's", async () => {
    const core = await followingCore()
    twoRounds(core)

    const answerId = await ask(core)
    await ended(core, answerId)

    expect(stepsHeard(core, answerId).map(({ tool }) => tool)).toEqual(["search", "read", "search"])
    expect(core.platform.allowList.hosts()).toEqual(["api.openai.com"])
    // Its provider is the test's stand-in, reached without the network: nothing at all may go through the core's network seam.
    expect(core.platform.http.requests).toEqual([])
  })

  test("changes no table but those that keep the answer, its model calls and the read record", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    twoRounds(core)
    const before = everyRow(db)

    const answerId = await ask(core)
    await ended(core, answerId)

    const after = everyRow(db)
    const changed = [...after.keys()].filter((table) => !isDeepStrictEqual(after.get(table), before.get(table)))
    expect(stepsHeard(core, answerId)).toHaveLength(3)
    expect([...after.keys()]).toEqual([...before.keys()])
    // Its citations would change too, were there a line to cite anything.
    expect(changed).toEqual(["answer", "answer_object", "model_call", "read_audit"])
  })

  test("writes no word of what it searched for, or of the titles of what it read, to the log", async () => {
    const core = await followingCore()
    twoRounds(core)

    const answerId = await ask(core)
    await ended(core, answerId)

    const said = (await core.client.call("answer.get", { answerId })).trail.map((step) => step.say)
    const words = said.flatMap((words) => words.match(/[\p{L}\p{N}]+/gu) ?? [])
    expect(said).toEqual([LUNCH_WORDS, TICKET_TITLE, RETRIES_WORDS])
    expect(timingOf(core, answerId)).toMatchObject({ rounds: 2, toolCalls: 3 })
    core.platform.logger.assertNoContent([...said, ...words])
  })

  test("sends a turn the runner cuts for its first word once: the answer fails at 20,000 ms, with no second try behind it", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    core.llm.reply(NEEDS_DEEP).reply([{ pauseMs: 60_000 }, searching("call-1", LUNCH_WORDS)])
    const answerId = await ask(core)
    await until(core, () => deepTurns(core).length === 1)

    core.platform.clock.advance(19_999)
    const before = { ...(await standing(core, answerId)), done: doneOf(core, answerId) }
    core.platform.clock.advance(1)
    const done = await ended(core, answerId)
    // Sent again, the turn would have gone out 250 ms after the cut.
    core.platform.clock.advance(5_000)
    await core.client.call("health", {})

    expect(before).toEqual({ state: "running", turns: 1, done: undefined })
    expect(done).toMatchObject({ outcome: "failed", error: "provider_error" })
    expect(deepCalls(db, answerId)).toEqual([{ outcome: "timeout", errorCode: "first_token" }])
    expect(deepTurns(core)).toHaveLength(1)
    expect(timingOf(core, answerId)).toMatchObject({ rounds: 0, toolCalls: 0, followUpMs: 20_000 })
  })

  // Deep answers are served by a provider that takes no tools, or by one the settings name with no key for it: either way no
  // deeper search can be asked of them.
  test.each([
    ["an Anthropic key alone", "anthropic", null],
    ["an OpenAI key alone, with Deep answers set to an Anthropic model", "openai", "anthropic"],
    ["an Anthropic key alone, with Deep answers set to an OpenAI model", "anthropic", "openai"]
  ] as const)("is not available on %s: the answer says so, and nothing of it is started or sent", async (_on, keyed, deepOn) => {
    const core = await coreHolding({ [keyNameOf(keyed)]: `made-up-${keyed}-key-0123456789` })
    const db = ownConnection(core)
    if (deepOn !== null) {
      const deep = { provider: deepOn, ...CATALOG[deepOn].roles["answer.deep"] }
      await core.client.call("settings.set", {
        changes: { "models.roles": { "answer.fast": null, "answer.deep": deep, classify: null, extract: null } }
      })
    }
    core.providers[keyed].reply(NEEDS_DEEP)

    const answerId = await ask(core)
    const done = await ended(core, answerId)

    expect(done).toMatchObject({ outcome: "not_recorded", reason: "deep_unavailable" })
    // The fast path's one request, and no turn that offers the deeper search's tools, to either provider.
    expect(Object.values(core.providers).flatMap(({ requests }) => requests.map(({ tools }) => tools))).toEqual([undefined])
    expect(core.heard.some((event) => event.name === "answer.state" && event.params.state === "following_up")).toBe(false)
    expect(db.all("SELECT follow_up_at AS startedAt, follow_up_version AS version FROM answer WHERE id = ?", answerId)).toEqual([
      { startedAt: null, version: null }
    ])
  })
})

describe("a deeper search and the cap on what Kuroko spends by itself, through a whole core", () => {
  test("meters its turns, its round's embedding and its lines' checks as unasked, and its first search as asked", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    core.llm.checkReplyAlways(confirming)
    core.llm
      .reply(NEEDS_DEEP)
      .reply([searching("call-1", LUNCH_WORDS)])
      .reply((request) => [`${LUNCH_SAID} [E${numberHolding(request, LUNCH_SAID)}]\n`])
    const since = lastCallRow(db)

    const answerId = await ask(core)
    const done = await ended(core, answerId)

    const calls = callsAfter(db, since)
    expect(done).toMatchObject({ outcome: "cited" })
    expect(stepsHeard(core, answerId).map(({ tool }) => tool)).toEqual(["search"])
    // No meeting runs, so nothing is embedded in the background: the one call made for no answer is the question's search.
    expect(callsFor(calls, null)).toEqual(["embed asked"])
    expect(callsFor(calls, answerId)).toEqual([
      "answer.deep unprompted",
      "answer.deep unprompted",
      "answer.fast asked",
      "classify unprompted",
      "embed unprompted"
    ])
    expect(calls).toHaveLength(6)
    expect(queriesEmbedded(core)).toEqual([[QUESTION], [LUNCH_WORDS]])
  })

  test("starts no deeper search while the cap holds, leaving the answer as its first search ended", async () => {
    const core = await followingCore()
    const db = ownConnection(core)
    // Only once every chunk has its vector: a cap of 0 holds their embedding too.
    await core.client.call("settings.set", { changes: { "cost.dailyCapUsd": 0 } })
    const pausedAtZero = (await core.client.call("usage.budget", {})).paused
    core.llm.reply(NEEDS_DEEP)

    const held = await ask(core)
    const heldDone = await ended(core, held)
    const deepTurnsWhileHeld = deepTurns(core).length
    await core.client.call("settings.set", { changes: { "cost.dailyCapUsd": 5 } })
    core.llm.reply(NEEDS_DEEP).reply(NOT_RECORDED)
    const freed = await ask(core)
    const freedDone = await ended(core, freed)

    expect(pausedAtZero).toBe("over_cap")
    expect(heldDone).toMatchObject({ outcome: "not_recorded", reason: "needs_deep_search" })
    expect(deepTurnsWhileHeld).toBe(0)
    expect(statesHeard(core, held)).not.toContain("following_up")
    expect(stepsHeard(core, held)).toEqual([])
    expect(db.all("SELECT follow_up_at AS startedAt, follow_up_version AS version FROM answer WHERE id = ?", held)).toEqual([
      { startedAt: null, version: null }
    ])
    // Raised again, the cap lets the same question's deeper search start: the cap alone held the first.
    expect(statesHeard(core, freed)).toContain("following_up")
    expect(freedDone).toMatchObject({ outcome: "not_recorded", reason: "model_said_so" })
    expect(deepTurns(core)).toHaveLength(1)
  })
})
