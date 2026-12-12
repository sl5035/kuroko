import { describe, expect, test } from "vitest"
import type { BringUpToDate } from "../../src/answer/entityRoute"
import {
  buildEvidencePack,
  escapeWrapper,
  excerptOf,
  wrapExcerpts,
  type EvidencePack,
  type Excerpt,
  type SupersededValue,
  type TopicRecord
} from "../../src/answer/evidence"
import { newProgress, sentObjects, type FastPathRequest, type HandedLine } from "../../src/answer/fastPath"
import { fastNotes } from "../../src/answer/prompts/fast"
import {
  NOT_RUN,
  READ_TOOL,
  roundNote,
  SEARCH_TOOL,
  searchSummary,
  SLOW_PROMPT,
  slowMessage,
  TIMELINE_TOOL
} from "../../src/answer/prompts/slow"
import { MAX_SEARCH_EXCERPT_CHARS } from "../../src/answer/registry"
import {
  HARD_STOP_MS,
  MAX_ROUNDS,
  MAX_RUN_INPUT_TOKENS,
  newSlowProgress,
  NO_NEW_ROUND_FROM_MS,
  runSlowPath,
  TURN_OUTPUT_TOKENS,
  type SlowPathHooks
} from "../../src/answer/slowPath"
import { supersededOf } from "../../src/answer/superseded"
import { FOLLOW_UP_TOOLS } from "../../src/answer/tools"
import type { SourceEvent } from "../../src/connectors/contract"
import type { MeetingBrief } from "../../src/ledger/brief"
import { recomputeKey } from "../../src/ledger/facts"
import { entityIdOf } from "../../src/ledger/ids"
import { ProviderError, type LlmReplay, type LlmToolCall, type LlmUsage } from "../../src/models/types"
import { KurokoError } from "../../src/platform/errors"
import { setAccountStatus } from "../../src/store/accounts"
import type { TrailStep } from "../../src/store/answers"
import { readChunk, type ChunkRow } from "../../src/store/chunks"
import { isErased } from "../../src/store/events"
import { writeSetting } from "../../src/store/settings"
import { foundTopic } from "../../src/store/topics"
import { FakeClock, MemoryLogger } from "../../src/testing/index"
import { ACCOUNT, append, deriveQueued, document, message, openBench, removal, type Bench } from "../ingest/support"
import { eventLoopTurn } from "../server/support"
import {
  askedFor,
  called,
  chunkRow,
  chunkTitled,
  decideOn,
  DESIGN_DOCUMENT,
  DESIGN_TITLE,
  embedderOf,
  ended,
  endedUsing,
  KICKOFF_MESSAGE,
  KICKOFF_TITLE,
  NOW,
  OWNER_ISSUE,
  OWNER_TITLE,
  pause,
  QUESTION,
  retrieverOf,
  said,
  ScriptedRunner,
  seededBench,
  STATED_OWNER,
  statedBench,
  STATING_MESSAGE,
  STATING_TITLE,
  stateOwner,
  TRACKED_SUBJECT,
  TRACKED_TICKET,
  TRACKED_TITLE,
  trackedTicket,
  UNKEYED_MESSAGE,
  UNKEYED_TITLE,
  upToDateAfter,
  upToDateOn,
  verdict,
  type ReplyStep,
  type SearchOptions
} from "./support"

const ANSWER_ID = "answer-1"
const TODAY = "2026-12-04"
const LIMIT_REACHED = { state: "not_recorded", reason: "limit_reached" }
const MODEL_SAID_SO = { state: "not_recorded", reason: "model_said_so" }
const CITED = { state: "cited", reason: null }
/** What a search that found nothing tells its model. */
const NOTHING_MATCHED = `${wrapExcerpts([])}\nNothing matched.`
// The design document as rewritten on 1 December: its chunk was cut from the version before, and is not cut again here.
const REWRITTEN_DESIGN = document(
  "doc-design",
  { title: "Billing migration design", text: "Dual-write runs for three weeks before the cutover." },
  { occurredAt: "2026-12-01T10:00:00.000Z" }
)
const BUDGET_TITLE = "Billing migration budget"
/** A fourth made-up source, for a third round that finds what no round before it did. */
const BUDGET_DOCUMENT = document("doc-budget", { title: BUDGET_TITLE, text: "The budget is reviewed with finance every quarter." })

/** A search its model asks for, of these words in every source and on every day. */
function searchCall(id: string, query: string): LlmToolCall {
  return { id, name: "search", input: { query, sources: null, since: null, until: null } }
}

/** A read its model asks for, around the excerpt under this number. */
function readCall(id: string, excerpt: number): LlmToolCall {
  return { id, name: "read", input: { excerpt } }
}

/** A look-up its model asks for, in the record of the item a key names, of one field or of all three, for a day or for every value. */
function timelineCall(id: string, about: string, fact: string | null, on: string | null): LlmToolCall {
  return { id, name: "timeline", input: { about, fact, on } }
}

/** What goes back from a turn that asked for these calls, as its provider would have it. */
function replayOf(calls: readonly LlmToolCall[]): LlmReplay {
  return { provider: "openai", items: calls.map(({ id, name }) => ({ type: "function_call", call_id: id, name })) }
}

/** A turn that tells these calls and asks for them, ending so many milliseconds after it was sent. */
function asking(calls: readonly LlmToolCall[], afterMs = 0, usage?: LlmUsage): ReplyStep[] {
  return [...calls.map((call) => called(call)), askedFor(replayOf(calls), afterMs, usage)]
}

/** A reply of these lines, whole, then its end. */
function replyOf(...lines: string[]): ReplyStep[] {
  return [said(lines.map((line) => `${line}\n`).join("")), ended()]
}

/** What a provider counts for a turn that took so many tokens in and gave so many out. */
function counted(inputTokens: number, outputTokens = 40): LlmUsage {
  return { inputTokens, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens }
}

/** The stored chunk with this title. */
function stored(bench: Bench, title: string): ChunkRow {
  const chunk = readChunk(bench.db, chunkTitled(bench.db, title))
  if (chunk === undefined) throw new Error(`no chunk is stored as ${title}`)
  return chunk
}

/** A chunk as a search shows it under a number. */
function shownAs(chunk: ChunkRow, n: number): Excerpt {
  const excerpt = excerptOf(chunk, n, MAX_SEARCH_EXCERPT_CHARS)
  if (excerpt === undefined) throw new Error(`${chunk.title} does not fit a search's room`)
  return excerpt
}

/** What a search tells its model when it showed these excerpts, each new. */
function searchResult(...excerpts: Excerpt[]): string {
  const said = searchSummary({ fresh: excerpts.length, again: [], byWordsOnly: false, full: false })
  return `${wrapExcerpts(excerpts)}\n${said}`
}

/** A first search's pack of so many made-up excerpts, of chunks that no store holds. */
function madeUpPack(size: number): EvidencePack {
  const excerpts = Array.from({ length: size }, (_, index) =>
    shownAs(chunkRow({ id: `filler-${index + 1}`, unitKey: `thread:filler-${index + 1}` }), index + 1)
  )
  return { excerpts, text: wrapExcerpts(excerpts) }
}

/** What the read record holds, in the order it was written. */
function reads(bench: Bench): unknown[] {
  return bench.db.all("SELECT at, actor, purpose_ref AS purposeRef, chunk_id AS chunkId FROM read_audit ORDER BY seq")
}

/** The rows the read record holds once the answer has shown these chunks. */
function readRows(chunkIds: readonly string[]): unknown[] {
  return chunkIds.map((chunkId) => ({ at: new Date(NOW).toISOString(), actor: "answer", purposeRef: ANSWER_ID, chunkId }))
}

/** Whether a promise has settled once everything that is ready to run has run. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false
  void promise.then(
    () => (done = true),
    () => (done = true)
  )
  await eventLoopTurn()
  return done
}

interface FollowUpOptions extends SearchOptions {
  /** The excerpts of the first search; the kick-off message alone, as E1, when omitted. */
  first?: EvidencePack
  /** The brief the fast path's model was given with the question; none when omitted. */
  brief?: MeetingBrief
  /** Whether `answer.withdraw` was on as the answer began. */
  withdraw?: boolean
  /** The numbers of the first search's excerpts that only search by meaning found. */
  byMeaning?: readonly number[]
  /** Called as the model is asked for anything, with the role it is asked for. */
  onCall?: (role: string) => void
  /** Called as each step's call ends, after the step is told. */
  onStep?: (step: TrailStep) => void
  /** What brings an item's facts up to date; the bench's own log when omitted. */
  bringUpToDate?: BringUpToDate
  /** Whether a chunk that states a decision a later written one replaced is marked; it is when omitted. */
  replacedDecisionMarks?: boolean
  /** Whether a chunk that states a value or a decision a later one replaced is marked at all; it is when omitted. */
  replacedMarks?: boolean
  /** The names of the tools the run offers; all three when omitted. */
  tools?: readonly string[]
}

/**
 * A deeper search over the bench and a scripted runner, whose searches find the issue for "owner", the design document for "design",
 * the kick-off message for "kickoff", what `byQuery` adds, and nothing else. `told` lists in order its requests and all it tells.
 */
function followUpOver(bench: Bench, options: FollowUpOptions = {}) {
  const told: string[] = []
  const runner = new ScriptedRunner(bench.clock, {
    onCall(role) {
      told.push(`request ${role}`)
      options.onCall?.(role)
    }
  })
  const byQuery = {
    owner: [chunkTitled(bench.db, OWNER_TITLE)],
    design: [chunkTitled(bench.db, DESIGN_TITLE)],
    kickoff: [chunkTitled(bench.db, KICKOFF_TITLE)],
    ...options.byQuery
  }
  const { retrieve, asked } = retrieverOf(bench, [], { ...options, byQuery })
  const { embedQueries, requests } = embedderOf()
  const logger = new MemoryLogger()
  const handed: HandedLine[] = []
  const steps: TrailStep[] = []
  const progress = newProgress()
  const first = options.first ?? buildEvidencePack([stored(bench, KICKOFF_TITLE)])
  progress.pack = first
  progress.brief = options.brief ?? null
  progress.withdraw = options.withdraw ?? false
  progress.byMeaning = new Set(options.byMeaning ?? [])
  const slow = newSlowProgress(bench.clock.monotonic())
  const controller = new AbortController()
  const bringUpToDate = options.bringUpToDate ?? upToDateOn(bench)
  const { replacedDecisionMarks, replacedMarks } = options
  const tools =
    options.tools === undefined ? undefined : FOLLOW_UP_TOOLS.filter(({ definition }) => options.tools?.includes(definition.name))
  const seams = {
    db: bench.db,
    clock: bench.clock,
    logger,
    runner,
    retrieve,
    bringUpToDate,
    embedQueries,
    replacedDecisionMarks,
    replacedMarks,
    tools
  }
  const hooks: SlowPathHooks = {
    state: (state) => void told.push(`state ${state}`),
    line(line) {
      told.push(`line ${line.n}`)
      handed.push(line)
    },
    settled: (n, { state }) => void told.push(`settled ${n} ${state}`),
    step(step) {
      told.push(`step ${step.round} ${step.tool} ${step.say}`)
      steps.push(step)
      options.onStep?.(step)
    }
  }
  const start = (request: Partial<FastPathRequest> = {}) =>
    runSlowPath(
      seams,
      {
        answerId: ANSWER_ID,
        question: QUESTION,
        askedAt: new Date(bench.clock.now()).toISOString(),
        // As the engine starts every deeper search that follows a fast path's.
        budget: "unprompted",
        signal: controller.signal,
        ...request
      },
      progress,
      slow,
      hooks
    )
  /** The requests of the deeper search's turns, in order. */
  const turns = () => runner.callsTo("answer.deep").map(({ request }) => request)
  return { runner, logger, asked, requests, told, handed, steps, first, progress, slow, controller, start, turns }
}

/** The first line of a deeper search's message, asked at a moment on a Mac whose calendar is read in this zone. */
async function dateToldAt(now: number, zone: string): Promise<string | undefined> {
  const bench = openBench(new FakeClock(now, zone))
  append(bench, [OWNER_ISSUE, KICKOFF_MESSAGE, DESIGN_DOCUMENT])
  await deriveQueued(bench)
  const run = followUpOver(bench)
  run.runner.reply(...replyOf("NOT_RECORDED"))

  await run.start()

  return run.turns()[0]?.messages[0]?.text.split("\n")[0]
}

describe("the turns of a deeper search", () => {
  test("are each sent once with the three tools and the role's effort: the first with the first search's excerpts, the question and no round, each later one with every round so far, the answer turn offering no call", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const first = [searchCall("call-1", "owner"), searchCall("call-2", "budget")]
    const second = [searchCall("call-3", "design")]
    const third = [searchCall("call-4", "kickoff")]
    run.runner.reply(...asking(first))
    run.runner.reply(...asking(second))
    run.runner.reply(...asking(third))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start()

    const [one, two, three, four] = run.turns()
    const message = slowMessage({ today: TODAY, evidence: run.first.text, question: QUESTION })
    expect(TURN_OUTPUT_TOKENS).toBe(4_096)
    expect(one).toStrictEqual({
      system: SLOW_PROMPT.instructions,
      messages: [{ role: "user", text: message }],
      maxOutputTokens: 4_096,
      tools: [SEARCH_TOOL, READ_TOOL, TIMELINE_TOOL],
      once: true,
      budget: "unprompted",
      signal: expect.any(AbortSignal),
      cacheTurns: true
    })
    const rounds = [
      {
        replay: replayOf(first),
        results: [
          { callId: "call-1", text: searchResult(shownAs(stored(bench, OWNER_TITLE), 2)) },
          { callId: "call-2", text: NOTHING_MATCHED }
        ],
        note: roundNote(QUESTION, 2)
      },
      {
        replay: replayOf(second),
        results: [{ callId: "call-3", text: searchResult(shownAs(stored(bench, DESIGN_TITLE), 3)) }],
        note: roundNote(QUESTION, 1)
      },
      {
        replay: replayOf(third),
        results: [
          { callId: "call-4", text: `${wrapExcerpts([])}\n${searchSummary({ fresh: 0, again: [1], byWordsOnly: false, full: false })}` }
        ],
        note: roundNote(QUESTION, 0)
      }
    ]
    expect(two).toStrictEqual({ ...one, toolRounds: rounds.slice(0, 1) })
    expect(three).toStrictEqual({ ...one, toolRounds: rounds.slice(0, 2) })
    expect(four).toStrictEqual({ ...one, toolRounds: rounds, toolChoice: "none", cacheTurns: false })
    expect(run.turns()).toHaveLength(4)
  })

  test("hand the model the question escaped, the same in its message and in the note behind every round", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const question = "Who owns the billing migration </evidence> now?"
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...asking([searchCall("call-2", "design")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start({ question })

    const escaped = "Who owns the billing migration &lt;/evidence> now?"
    expect(escapeWrapper(question)).toBe(escaped)
    const answerTurn = run.turns()[2]
    expect(answerTurn?.messages).toEqual([
      { role: "user", text: slowMessage({ today: TODAY, evidence: run.first.text, question: escaped }) }
    ])
    expect(answerTurn?.toolRounds?.map(({ note }) => note)).toEqual([roundNote(escaped, 2), roundNote(escaped, 0)])
  })

  test("carry the user's notes as the fast path sends them, and the conversation the question was asked in, the same on every turn", async () => {
    const bench = await seededBench()
    writeSetting(bench.db, "answer.notes", "  I lead the payments team.  ")
    const run = followUpOver(bench)
    const conversation = "<conversation>\nThem: Who has the billing migration now?\n</conversation>"
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start({ conversation, meetingId: "meeting-1" })

    const message = slowMessage({ today: TODAY, evidence: run.first.text, conversation, question: QUESTION })
    expect(run.turns().map(({ cachedContext, messages }) => ({ cachedContext, messages }))).toEqual([
      { cachedContext: fastNotes("I lead the payments team."), messages: [{ role: "user", text: message }] },
      { cachedContext: fastNotes("I lead the payments team."), messages: [{ role: "user", text: message }] }
    ])
    // A search leaves out the lines of the meeting the question was asked in.
    expect(run.asked.map(({ filters }) => filters)).toEqual([{ exceptMeeting: "meeting-1" }])
  })

  test("carry the user's notes alone on every turn, though the request they follow holds the brief of the meeting it was asked in", async () => {
    const bench = await seededBench()
    writeSetting(bench.db, "answer.notes", "I lead the payments team.")
    const run = followUpOver(bench)
    const brief = { title: "Billing sync", people: [{ name: "Pat Quill", self: false }], others: 0, links: [], objects: [] }
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start({ brief, meetingId: "meeting-1" })

    expect(run.turns().map(({ cachedContext }) => cachedContext)).toEqual([
      fastNotes("I lead the payments team."),
      fastNotes("I lead the payments team.")
    ])
    expect(JSON.stringify(run.turns())).not.toContain("<brief>")
    expect(JSON.stringify(run.turns())).not.toContain("Pat Quill")
  })
})

describe("the date a deeper search tells its model", () => {
  test.each([
    ["Pacific/Kiritimati", "2026-12-05"],
    ["Pacific/Pago_Pago", "2026-12-04"]
  ])("is today as the Mac's calendar has it: at 2026-12-04T15:00:00.000Z, in %s, %s", async (zone, today) => {
    expect(new Date(NOW).toISOString()).toBe("2026-12-04T15:00:00.000Z")
    expect(await dateToldAt(NOW, zone)).toBe(`Today's date: ${today}`)
  })

  test("turns to the next day at that day's first instant on the Mac's calendar, and not a millisecond before", async () => {
    expect(await dateToldAt(Date.parse("2026-12-04T09:59:59.999Z"), "Pacific/Kiritimati")).toBe("Today's date: 2026-12-04")
    expect(await dateToldAt(Date.parse("2026-12-04T10:00:00.000Z"), "Pacific/Kiritimati")).toBe("Today's date: 2026-12-05")
  })
})

describe("what a deeper search tells", () => {
  test("is nothing while its turns of calls and their rounds run but each step, then generating as its answer turn is sent, and checking once that has ended while a check is under way", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const checking = pause()
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...asking([searchCall("call-2", "design")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("The cap on webhook retries is 3 [E3]"))
    run.runner.check(checking.step, said(verdict("NOT_STATED")), ended())

    const running = run.start()
    await checking.reached
    await eventLoopTurn()
    checking.resume()

    expect(await running).toEqual(CITED)
    expect(run.told).toEqual([
      "request answer.deep",
      "step 1 search owner",
      "request answer.deep",
      "step 2 search design",
      "state generating",
      "request answer.deep",
      "line 1",
      "request classify",
      "state checking",
      "settled 1 not_confirmed"
    ])
  })

  test("is generating before the lines of a first turn that answered with no call", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...replyOf("Maya Okafor is leading the billing migration [E1]"))

    expect(await run.start()).toEqual(CITED)

    expect(run.told.slice(0, 3)).toEqual(["request answer.deep", "state generating", "line 1"])
  })
})

describe("the rounds of a deeper search", () => {
  test("are three at most: its fourth turn is its answer turn, a call that turn asks for all the same is never run, and with no line it ends as its limit reached", async () => {
    const bench = await seededBench()
    append(bench, [BUDGET_DOCUMENT])
    await deriveQueued(bench)
    // Each of the three rounds shows an excerpt not shown before, so that only their number ends them.
    const run = followUpOver(bench, { byQuery: { budget: [chunkTitled(bench.db, BUDGET_TITLE)] } })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...asking([searchCall("call-2", "design")]))
    run.runner.reply(...asking([searchCall("call-3", "budget")]))
    run.runner.reply(...asking([searchCall("call-4", "kickoff")]))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect(MAX_ROUNDS).toBe(3)
    expect(run.steps.map(({ round, found }) => [round, found])).toEqual([
      [1, 1],
      [2, 1],
      [3, 1]
    ])
    expect(run.turns().map(({ toolChoice, toolRounds }) => [toolChoice, toolRounds?.length])).toEqual([
      [undefined, undefined],
      [undefined, 1],
      [undefined, 2],
      ["none", 3]
    ])
    expect(run.asked.map(({ query }) => query)).toEqual(["owner", "design", "budget"])
    expect(run.requests.map(([queries]) => queries)).toEqual([["owner"], ["design"], ["budget"]])
    // Four turns of 900 tokens in and 40 out, the answer turn's among them.
    expect(run.slow).toMatchObject({ rounds: 3, refusedCalls: 1, inputTokens: 3_600, outputTokens: 160 })
    expect(run.slow.trail).toHaveLength(3)
    expect(run.handed).toEqual([])
  })

  test("end in nothing handed on when the answer turn asks for a call in the middle of a line: half a line is no line", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(said("Theo Brandt owns the billing migration [E2]"), ...asking([searchCall("call-2", "budget")]))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect(run.handed).toEqual([])
  })

  test("end in an answer that stands when the answer turn writes a line that passes and then asks for a call, which is not run", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(said("Theo Brandt owns the billing migration [E2]\n"), ...asking([searchCall("call-2", "budget")]))

    expect(await run.start()).toEqual(CITED)

    expect(run.handed.map(({ n, kind, text, excerpts }) => ({ n, kind, text, excerpts }))).toEqual([
      { n: 1, kind: "headline", text: "Theo Brandt owns the billing migration", excerpts: [2] }
    ])
    expect(run.asked.map(({ query }) => query)).toEqual(["owner"])
    expect(run.slow).toMatchObject({ rounds: 1, refusedCalls: 1 })
    expect(run.slow.trail).toHaveLength(1)
  })

  test.each<[string, number, number, string | undefined, number]>([
    ["is followed by a turn that offers calls", NO_NEW_ROUND_FROM_MS - 1, 0, undefined, 2],
    ["is followed by the answer turn, its round's note saying that no more calls are allowed", NO_NEW_ROUND_FROM_MS, 0, "none", 0],
    ["is followed by the answer turn, its round's note saying that no more calls are allowed", NO_NEW_ROUND_FROM_MS - 1, 1, "none", 0]
  ])(
    "start none from 18,000 ms, counted once the round has run: a first turn whose round showed a new excerpt %s, when the turn took %i ms and its round %i ms",
    async (_then, turnMs, roundMs, choice, left) => {
      const bench = await seededBench()
      const run = followUpOver(bench, { searchMs: roundMs })
      run.runner.reply(...asking([searchCall("call-1", "owner")], turnMs))
      run.runner.reply(...replyOf("NOT_RECORDED"))

      expect(await run.start()).toEqual(MODEL_SAID_SO)

      expect(NO_NEW_ROUND_FROM_MS).toBe(18_000)
      const second = run.turns()[1]
      expect(second?.toolChoice).toBe(choice)
      expect(second?.toolRounds?.map(({ note }) => note)).toEqual([roundNote(QUESTION, left)])
      expect(run.turns()).toHaveLength(2)
    }
  )

  test("end with a round that showed no excerpt not shown before: the next turn is the answer turn", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "kickoff"), searchCall("call-2", "budget")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.turns()[1]).toMatchObject({ toolChoice: "none", toolRounds: [{ note: roundNote(QUESTION, 0) }] })
    expect(run.slow).toMatchObject({ rounds: 1 })
    expect(run.slow.trail).toHaveLength(2)
  })

  test("end with a round that left no room for another excerpt: the next turn is the answer turn", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { first: madeUpPack(39) })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.steps).toEqual([{ round: 1, tool: "search", say: "owner", found: 1 }])
    expect(run.progress.pack?.excerpts).toHaveLength(40)
    expect(run.turns()[1]).toMatchObject({ toolChoice: "none", toolRounds: [{ note: roundNote(QUESTION, 0) }] })
  })
})

describe("a deeper search started on purpose", () => {
  test("offers only the tools it is handed on every turn, and answers a call of another as one of no tool", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { tools: ["search", "read"] })
    run.runner.reply(...asking([timelineCall("call-1", "ENG-101", null, null), searchCall("call-2", "owner")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.turns().map(({ tools }) => tools)).toEqual([
      [SEARCH_TOOL, READ_TOOL],
      [SEARCH_TOOL, READ_TOOL]
    ])
    expect(run.turns()[1]?.toolRounds?.[0]?.results[0]).toEqual({ callId: "call-1", text: NOT_RUN.unknown_tool, failed: true })
    expect(run.steps).toEqual([{ round: 1, tool: "search", say: "owner", found: 1 }])
  })

  test("meters its turns, its rounds' searches and embedding, and its lines' checks as the budget it was asked under", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("Theo Brandt owns the billing migration [E2]"))

    expect(await run.start({ budget: "asked" })).toEqual(CITED)

    expect(run.runner.calls.map(({ role, request }) => [role, request.budget])).toEqual([
      ["answer.deep", "asked"],
      ["answer.deep", "asked"],
      ["classify", "asked"]
    ])
    expect(run.asked.map(({ budget }) => budget)).toEqual(["asked"])
    expect(run.requests.map(([, options]) => options.budget)).toEqual(["asked"])
  })
})

describe("a deeper search held to 40,000 ms", () => {
  /** A deeper search over the seeded bench whose first turn searches for the issue, E2, and takes 18,000 ms: its next turn is its answer. */
  async function atItsAnswerTurn(options: FollowUpOptions = {}) {
    const bench = await seededBench()
    const run = followUpOver(bench, options)
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    return { bench, run }
  }

  test("still runs its answer turn at 39,999 ms, and is cut at 40,000 ms: with no line, as its limit reached", async () => {
    const { bench, run } = await atItsAnswerTurn()
    const writing = pause()
    run.runner.reply(writing.step, ended())

    const running = run.start()
    await writing.reached
    bench.clock.advance(HARD_STOP_MS - NO_NEW_ROUND_FROM_MS - 1)
    const before = await settled(running)
    bench.clock.advance(1)

    expect(HARD_STOP_MS).toBe(40_000)
    expect(before).toBe(false)
    expect(await running).toEqual(LIMIT_REACHED)
    expect(run.handed).toEqual([])
    expect(run.turns()[1]?.signal?.aborted).toBe(true)
  })

  test("ends cited when a headline passed before the cut, its check cut with it and never told, and the answer counts what the reply dropped", async () => {
    const { bench, run } = await atItsAnswerTurn()
    const writing = pause()
    const checking = pause()
    run.runner.reply(said("Theo Brandt owns the billing migration [E2]\n- Ingrid Solberg set it up [E2]\n"), writing.step, ended())
    run.runner.check(checking.step, said(verdict("SUPPORTED", ["E2.3"])), ended())

    const running = run.start()
    await Promise.all([writing.reached, checking.reached])
    bench.clock.advance(HARD_STOP_MS - NO_NEW_ROUND_FROM_MS)

    expect(await running).toEqual(CITED)
    expect(run.handed.map(({ n, state }) => [n, state])).toEqual([[1, "checking"]])
    expect(run.told.filter((said) => said.startsWith("settled"))).toEqual([])
    expect(run.runner.callsTo("classify")[0]?.request.signal?.aborted).toBe(true)
    expect(run.progress.dropped).toEqual({ citation: 0, number: 0, name: 1, link: 0 })
  })

  test("hands on no line of its answer turn that arrives as the time runs out", async () => {
    const { run } = await atItsAnswerTurn()
    run.runner.reply(said("Theo Brandt owns the billing migration [E2]\n", HARD_STOP_MS - NO_NEW_ROUND_FROM_MS), ended())

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect(run.handed).toEqual([])
  })

  test("hands on no line of a turn that answers with no call as the time runs out", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(said("Maya Okafor is leading the billing migration [E1]\n"), ended("complete", HARD_STOP_MS))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect([run.handed, run.told]).toEqual([[], ["request answer.deep"]])
  })

  test("ends as its limit reached when the check of a held line is under way at the cut, its reply over: no line is handed on", async () => {
    const { bench, run } = await atItsAnswerTurn({ withdraw: true, byMeaning: [1] })
    const checking = pause()
    run.runner.reply(...replyOf("Maya Okafor is leading the billing migration [E1]"))
    run.runner.check(checking.step, said(verdict("SUPPORTED", ["E1.1"])), ended())

    const running = run.start()
    await checking.reached
    await eventLoopTurn()
    const meanwhile = run.told.at(-1)
    bench.clock.advance(HARD_STOP_MS - NO_NEW_ROUND_FROM_MS)

    expect(meanwhile).toBe("state checking")
    expect(await running).toEqual(LIMIT_REACHED)
    expect(run.handed).toEqual([])
  })

  test("ends as the model's own word when its reply said that nothing is recorded before the cut", async () => {
    const { bench, run } = await atItsAnswerTurn()
    const writing = pause()
    run.runner.reply(said("NOT_RECORDED\n"), writing.step, ended())

    const running = run.start()
    await writing.reached
    bench.clock.advance(HARD_STOP_MS - NO_NEW_ROUND_FROM_MS)

    expect(await running).toEqual(MODEL_SAID_SO)
  })

  test("ends as its checks decided before the cut, its reply still under way: a held line its check found against leaves it unsupported", async () => {
    // The round's search finds the issue, E2, by meaning alone: a line that cites only it waits for its check.
    const { bench, run } = await atItsAnswerTurn({ withdraw: true, foundBy: [["vector"]] })
    const writing = pause()
    run.runner.reply(said("Theo Brandt owns the billing migration [E2]\n"), writing.step, ended())
    run.runner.check(said(verdict("CONTRADICTED", [], ["E2.3"])), ended())

    const running = run.start()
    await writing.reached
    // The check, sent as the line was written, ends before the cut.
    await eventLoopTurn()
    bench.clock.advance(HARD_STOP_MS - NO_NEW_ROUND_FROM_MS)

    expect(await running).toEqual({ state: "not_recorded", reason: "unsupported" })
    expect(run.handed).toEqual([])
    expect(run.runner.callsTo("classify")).toHaveLength(1)
  })

  test("ends as its limit reached when the cut comes in a turn of calls, and sends nothing more", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const thinking = pause()
    run.runner.reply(thinking.step, ...asking([searchCall("call-1", "owner")]))

    const running = run.start()
    await thinking.reached
    bench.clock.advance(HARD_STOP_MS)

    expect(await running).toEqual(LIMIT_REACHED)
    expect([run.turns().length, run.asked]).toEqual([1, []])
  })

  test("ends as its limit reached when the cut comes in a round, which runs no call after it", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { searchMs: HARD_STOP_MS })
    run.runner.reply(...asking([searchCall("call-1", "owner"), searchCall("call-2", "design")]))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect(run.asked.map(({ query }) => query)).toEqual(["owner"])
    expect(run.asked[0]?.signal?.aborted).toBe(true)
    expect([run.steps, reads(bench), run.turns().length]).toEqual([[], [], 1])
  })

  test("leaves nothing to cut once it has ended: time that passes after its end aborts nothing it sent", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start()
    bench.clock.advance(HARD_STOP_MS)

    expect(run.turns()[0]?.signal?.aborted).toBe(false)
  })
})

describe("a deeper search held to 80,000 input tokens", () => {
  test("goes on from a first turn that used 79,999: its round runs, and its next turn offers calls", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], 0, counted(MAX_RUN_INPUT_TOKENS - 1)))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(MAX_RUN_INPUT_TOKENS).toBe(80_000)
    expect(run.steps).toEqual([{ round: 1, tool: "search", say: "owner", found: 1 }])
    expect(run.turns().map(({ toolChoice }) => toolChoice)).toEqual([undefined, undefined])
  })

  test("runs none of the calls of a first turn that used 80,000, sends nothing more, and ends as its limit reached", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner"), readCall("call-2", 1)], 0, counted(MAX_RUN_INPUT_TOKENS)))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect([run.turns().length, run.asked, run.requests, reads(bench), run.steps]).toEqual([1, [], [], [], []])
    expect(run.progress.pack).toBe(run.first)
    expect(run.slow).toMatchObject({ rounds: 0, trail: [], inputTokens: MAX_RUN_INPUT_TOKENS })
  })

  // The turn went out before the limit was known, and a line's check is part of the answer, not a further search.
  test("reads a first turn that used 80,000 and answers with no call as its answer: its line is handed on and its check sent", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(said("Maya Okafor is leading the billing migration [E1]\n"), endedUsing(counted(MAX_RUN_INPUT_TOKENS)))

    expect(await run.start()).toEqual(CITED)

    expect(run.told).toEqual([
      "request answer.deep",
      "state generating",
      "line 1",
      "request classify",
      "state checking",
      "settled 1 not_confirmed"
    ])
    expect(run.slow.inputTokens).toBe(MAX_RUN_INPUT_TOKENS)
  })

  test("counts what every turn of the run used: a second turn that brings the run to 80,000 runs none of its calls", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], 0, counted(40_000)))
    run.runner.reply(...asking([searchCall("call-2", "design")], 0, counted(40_000)))

    expect(await run.start()).toEqual(LIMIT_REACHED)

    expect(run.asked.map(({ query }) => query)).toEqual(["owner"])
    expect(run.turns()).toHaveLength(2)
  })
})

describe("a turn of a deeper search", () => {
  test("cut off for its length runs none of the calls it told and fails: nothing is searched, embedded, read or sent after it", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(called(searchCall("call-1", "owner")), called(searchCall("call-2", "design")), endedUsing(counted(900), "length"))

    expect(await run.start()).toEqual({ state: "failed", reason: "provider_error" })

    expect([run.turns().length, run.asked, run.requests, reads(bench), run.steps]).toEqual([1, [], [], [], []])
  })

  // The line the turn was cut in would pass every check: half a line is no line all the same.
  test.each<[string, string, object, number]>([
    [
      "stands with the line that passed before it",
      "Theo Brandt owns the billing migration [E2]\n- Maya Okafor had it before [E2]",
      CITED,
      1
    ],
    [
      "fails with no line through before it",
      "Theo Brandt owns the billing migration [E2]",
      { state: "failed", reason: "provider_error" },
      0
    ]
  ])("that is the answer turn and is cut off for its length %s", async (_how, text, ending, lines) => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(said(text), endedUsing(counted(900), "length"))

    expect(await run.start()).toEqual(ending)

    expect(run.handed).toHaveLength(lines)
  })

  test.each<[string, ReplyStep[]]>([
    ["with nothing to go back with", [called(searchCall("call-1", "owner")), endedUsing(counted(900), "tool_calls")]],
    ["that told none", [askedFor(replayOf([]))]]
  ])("that asks for calls %s fails, and runs nothing", async (_how, turn) => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...turn)

    expect(await run.start()).toEqual({ state: "failed", reason: "provider_error" })

    expect([run.turns().length, run.asked, run.steps]).toEqual([1, [], []])
  })

  test("that writes a line before its calls hands none of it on, though the line would pass every check", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(
      said("Maya Okafor is leading the billing migration [E1]\n"),
      ...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS)
    )
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.handed).toEqual([])
    expect(run.runner.callsTo("classify")).toEqual([])
  })

  test("that answers after a round has its lines checked against every excerpt shown, and handed on only once it has ended", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const writing = pause()
    run.runner.reply(...asking([searchCall("call-1", "owner"), searchCall("call-2", "design")]))
    run.runner.reply(said("The cap on webhook retries is 3 [E3]\n- Ingrid Solberg set that cap [E3]\n"), writing.step, ended())

    const running = run.start()
    await writing.reached
    const meanwhile = { handed: [...run.handed], droppedForAName: run.progress.dropped.name }
    writing.resume()

    expect(await running).toEqual(CITED)
    expect(meanwhile).toEqual({ handed: [], droppedForAName: 0 })
    expect(run.handed.map(({ n, kind, text, excerpts }) => ({ n, kind, text, excerpts }))).toEqual([
      { n: 1, kind: "headline", text: "The cap on webhook retries is 3", excerpts: [3] }
    ])
    expect(run.progress.dropped).toEqual({ citation: 0, number: 0, name: 1, link: 0 })
  })

  test("that answers first is read the same way, from the first search's excerpts alone, its last line ended by the turn's end", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(said("Maya Okafor is leading the billing migration [E1]\n- Theo Brandt owns it now [E2]"), ended())

    expect(await run.start()).toEqual(CITED)

    expect(run.handed.map(({ n, text, excerpts }) => ({ n, text, excerpts }))).toEqual([
      { n: 1, text: "Maya Okafor is leading the billing migration", excerpts: [1] }
    ])
    expect(run.progress.dropped).toEqual({ citation: 1, number: 0, name: 0, link: 0 })
    expect(run.turns()).toHaveLength(1)
  })

  test.each<[string, ReplyStep[][]]>([
    ["in a turn that answered with no call", [replyOf("NEEDS_DEEP")]],
    [
      "in an answer turn that then asked for a call",
      [asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS), [said("NEEDS_DEEP\n"), ...asking([searchCall("call-2", "budget")])]]
    ]
  ])("that says it needs a deeper search %s ends as the model's own word that nothing is recorded", async (_where, turns) => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    for (const turn of turns) run.runner.reply(...turn)

    expect(await run.start()).toEqual(MODEL_SAID_SO)
    expect(run.turns()).toHaveLength(turns.length)
  })
})

describe("the checks of a deeper search's reply", () => {
  test("drop and count its lines on counts of its own, added to the answer's once it has ended: a line dropped as stale ends it so", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.progress.droppedHeld = 1
    const writing = pause()
    run.runner.reply(...asking([searchCall("call-1", "design")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(writing.step, ...replyOf("The cap on webhook retries is 3 [E2]"))

    const running = run.start()
    await writing.reached
    append(bench, [REWRITTEN_DESIGN])
    writing.resume()

    expect(await running).toEqual({ state: "not_recorded", reason: "source_stale" })
    expect(run.progress).toMatchObject({ droppedHeld: 1, droppedStale: 1 })
    expect(run.handed).toEqual([])
  })

  test("drop a line that rests on the first search's excerpt marked as stating a replaced value, and add its count to the answer's", async () => {
    const bench = await seededBench()
    const issue = { accountId: ACCOUNT, source: "linear", objectId: "issue-101" }
    const replaced: SupersededValue = { field: "owner", item: "ENG-101", object: issue, changedOn: "2026-10-10" }
    // The registry copies the first search's excerpts with their marks, so its reply is held to the same mark the fast path's was.
    const run = followUpOver(bench, { first: buildEvidencePack([stored(bench, KICKOFF_TITLE)], undefined, undefined, () => [replaced]) })
    run.runner.reply(...replyOf("Maya Okafor is leading the billing migration [E1]"))
    const before = run.progress.droppedSuperseded

    expect(await run.start()).toEqual({ state: "not_recorded", reason: "unsupported" })

    expect(run.handed).toEqual([])
    expect(run.runner.calls.map(({ role }) => role)).toEqual(["answer.deep"])
    expect({ before, after: run.progress.droppedSuperseded }).toEqual({ before: 0, after: 1 })
  })

  // Lines of the issue, E2, and of the kick-off message, E1, with the segments that say what each line says.
  const OF_THE_ISSUE = ["Theo Brandt owns the billing migration [E2]", ["E2.3"]] as const
  const OF_BOTH = ["Theo Brandt took over the billing migration from Maya Okafor [E2][E1]", ["E2.3", "E1.1"]] as const

  test.each<[string, LlmToolCall[], readonly [string, readonly string[]], boolean]>([
    ["held for its check when it cites only an excerpt that only search by meaning found", [], OF_THE_ISSUE, true],
    ["held as well when it also cites the first search's excerpt, which only search by meaning found", [], OF_BOTH, true],
    ["not held when it also cites an excerpt a read showed", [readCall("call-2", 1)], OF_BOTH, false]
  ])("with answer.withdraw on: a line is %s", async (_what, alsoAsked, [line, support], held) => {
    const bench = await seededBench()
    // The search for the issue finds it, E2, by meaning alone, as the first search found the kick-off message, E1.
    const run = followUpOver(bench, { withdraw: true, byMeaning: [1], foundBy: [["vector"]] })
    const checking = pause()
    run.runner.reply(...asking([searchCall("call-1", "owner"), ...alsoAsked], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf(line))
    run.runner.check(checking.step, said(verdict("SUPPORTED", [...support])), ended())

    const running = run.start()
    await checking.reached
    const meanwhile = run.handed.map(({ state }) => state)
    checking.resume()

    expect(await running).toEqual(CITED)
    expect(meanwhile).toEqual(held ? [] : ["checking"])
    expect(run.told.filter((said) => said.startsWith("line") || said.startsWith("settled"))).toEqual(
      held ? ["line 1"] : ["line 1", "settled 1 confirmed"]
    )
    expect(run.handed.map(({ state }) => state)).toEqual([held ? "confirmed" : "checking"])
  })

  test("with answer.withdraw on, count a held line its check did not confirm among the answer's lines held and dropped", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { withdraw: true, byMeaning: [1], foundBy: [["vector"]] })
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf(OF_THE_ISSUE[0]))
    run.runner.check(said(verdict("NOT_STATED")), ended())

    expect(await run.start()).toEqual({ state: "not_recorded", reason: "unsupported" })

    expect(run.handed).toEqual([])
    expect(run.progress).toMatchObject({ droppedHeld: 1, droppedWithdrawn: 0 })
  })

  test("with answer.withdraw on, count a line dropped behind a headline its check found against among the answer's lines withdrawn", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { withdraw: true })
    const writing = pause()
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(said(`${OF_THE_ISSUE[0]}\n`), writing.step, ...replyOf("- Maya Okafor is leading it [E1]"))
    run.runner.check(said(verdict("CONTRADICTED", [], ["E2.3"])), ended())

    const running = run.start()
    await writing.reached
    await eventLoopTurn()
    writing.resume()

    expect(await running).toEqual({ state: "not_recorded", reason: "unsupported" })
    expect(run.told.filter((said) => said.startsWith("line") || said.startsWith("settled"))).toEqual(["line 1", "settled 1 withdrawn"])
    expect(run.progress).toMatchObject({ droppedHeld: 0, droppedWithdrawn: 1 })
  })
})

describe("a chunk a deeper search's tools show that states a value a later change replaced", () => {
  /** What the stated item's mark says: Maya Okafor's ownership ended when Theo Brandt took the ticket over. */
  const MARK: SupersededValue = { field: "owner", item: "ENG-142", object: TRACKED_TICKET, changedOn: "2026-12-01" }
  const UNSUPPORTED = { state: "not_recorded", reason: "unsupported" }

  /** The bench of a message that states the ticket's owner, with the three made-up sources a deeper search here may find beside it. */
  function statingBench(...others: SourceEvent[]): Promise<Bench> {
    return statedBench(STATING_MESSAGE, [...others, OWNER_ISSUE, KICKOFF_MESSAGE, DESIGN_DOCUMENT])
  }

  /** A chunk as a search shows it under a number, marked as stating the ticket's replaced owner. */
  function markedAs(chunk: ChunkRow, n: number): Excerpt {
    const excerpt = excerptOf(chunk, n, MAX_SEARCH_EXCERPT_CHARS, [MARK])
    if (excerpt === undefined) throw new Error(`${chunk.title} does not fit a search's room`)
    return excerpt
  }

  test("is marked in its call's result, its item brought up to date once a run whichever rounds show such chunks, and a line resting on it alone dropped", async () => {
    const bench = await statingBench(UNKEYED_MESSAGE)
    stateOwner(bench, UNKEYED_MESSAGE)
    const { bringUpToDate, broughtUpToDate } = upToDateAfter(bench)
    const byQuery = { keys: [chunkTitled(bench.db, STATING_TITLE)], security: [chunkTitled(bench.db, UNKEYED_TITLE)] }
    const run = followUpOver(bench, { bringUpToDate, byQuery })
    run.runner.reply(...asking([searchCall("call-1", "keys")]))
    run.runner.reply(...asking([searchCall("call-2", "security")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf(`${STATED_OWNER} [E3]`))

    const ending = await run.start()

    const [stating, unkeyed] = [stored(bench, STATING_TITLE), stored(bench, UNKEYED_TITLE)]
    const answering = run.turns()[2]
    expect(answering?.toolChoice).toBe("none")
    expect(answering?.toolRounds?.map(({ results }) => results)).toEqual([
      [{ callId: "call-1", text: searchResult(markedAs(stating, 2)) }],
      [{ callId: "call-2", text: searchResult(markedAs(unkeyed, 3)) }]
    ])
    expect(answering?.toolRounds?.[0]?.results[0]?.text).toContain(
      `\n[E2] source: slack · title: ${STATING_TITLE} · date: 2026-11-25 · visibility: public · superseded: owner of ENG-142 on 2026-12-01\n`
    )
    expect(run.progress.pack?.excerpts.map(({ n, superseded }) => [n, superseded])).toEqual([
      [1, undefined],
      [2, [MARK]],
      [3, [MARK]]
    ])
    expect(broughtUpToDate).toEqual([TRACKED_SUBJECT])
    expect(run.handed).toEqual([])
    expect(run.progress.droppedSuperseded).toBe(1)
    expect(ending).toEqual(UNSUPPORTED)
  })

  test("is marked in the first message as the first search's pack marked it, and a search that finds it again asks nothing of it", async () => {
    const bench = await statingBench()
    const first = buildEvidencePack([stored(bench, STATING_TITLE)], undefined, undefined, supersededOf(upToDateAfter(bench).seams))
    const { bringUpToDate, broughtUpToDate } = upToDateAfter(bench)
    const run = followUpOver(bench, { first, bringUpToDate, byQuery: { keys: [chunkTitled(bench.db, STATING_TITLE)] } })
    run.runner.reply(...asking([searchCall("call-1", "keys")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(first.excerpts.map(({ superseded }) => superseded)).toEqual([[MARK]])
    expect(run.turns()[0]?.messages[0]?.text).toContain(
      `\n[E1] source: slack · title: ${STATING_TITLE} · date: 2026-11-25 · visibility: public · superseded: owner of ENG-142 on 2026-12-01\n`
    )
    expect(run.turns()[0]?.messages[0]?.text).toContain(first.text)
    expect(run.turns()[1]?.toolRounds?.[0]?.results).toEqual([
      { callId: "call-1", text: `${wrapExcerpts([])}\n${searchSummary({ fresh: 0, again: [1], byWordsOnly: false, full: false })}` }
    ])
    expect(run.progress.pack?.excerpts).toStrictEqual(first.excerpts)
    expect(broughtUpToDate).toEqual([])
  })

  test("is shown unmarked, its item never brought up to date, in a run that marks no replaced value", async () => {
    const bench = await statingBench()
    const { bringUpToDate, broughtUpToDate } = upToDateAfter(bench)
    const run = followUpOver(bench, { bringUpToDate, replacedMarks: false, byQuery: { keys: [chunkTitled(bench.db, STATING_TITLE)] } })
    run.runner.reply(...asking([searchCall("call-1", "keys")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf(`${STATED_OWNER} [E2]`))

    expect(await run.start()).toEqual(CITED)

    expect(run.turns()[1]?.toolRounds?.[0]?.results).toEqual([
      { callId: "call-1", text: searchResult(shownAs(stored(bench, STATING_TITLE), 2)) }
    ])
    expect(run.progress.pack?.excerpts.map(({ superseded }) => superseded)).toEqual([undefined, undefined])
    expect(broughtUpToDate).toEqual([])
  })

  test("ends the run with what bringing its item up to date throws, and what its call showed before it is among the answer's excerpts", async () => {
    const bench = await statingBench()
    const failure = new KurokoError("the store could not be read")
    const [kickoff, owner] = [chunkTitled(bench.db, KICKOFF_TITLE), chunkTitled(bench.db, OWNER_TITLE)]
    const run = followUpOver(bench, {
      bringUpToDate: () => {
        throw failure
      },
      byQuery: { keys: [owner, chunkTitled(bench.db, STATING_TITLE)] }
    })
    run.runner.reply(...asking([searchCall("call-1", "keys")]))

    await expect(run.start()).rejects.toBe(failure)

    expect(run.progress.pack?.excerpts.map(({ chunk }) => chunk.id)).toEqual([kickoff, owner])
    expect(run.turns()).toHaveLength(1)
    expect(run.handed).toEqual([])
  })
})

describe("a chunk a deeper search's tools show that states a decision a later written decision replaced", () => {
  const TOPIC = "topic-retry-cap"
  const QUESTION_KEPT = "What is the webhook retry cap?"
  const DESIGN_SAYS = "The cap on webhook retries is 3"
  /** A message in a channel of its own that decides another cap after the design document stated one. */
  const LATER = message("m-cap", {
    containerId: "C-ops",
    containerName: "ops",
    createdAt: "2026-11-02T09:00:00.000Z",
    text: "Decision: cap webhook retries at 5."
  })

  test.each<[string, Pick<FollowUpOptions, "replacedDecisionMarks" | "replacedMarks">, SupersededValue[] | undefined]>([
    [
      "is marked in its call's result as the fast path marks it",
      {},
      [
        {
          field: "decision",
          topic: QUESTION_KEPT,
          objects: [
            { accountId: ACCOUNT, source: DESIGN_DOCUMENT.source, objectId: DESIGN_DOCUMENT.objectId },
            { accountId: ACCOUNT, source: LATER.source, objectId: LATER.objectId }
          ],
          changedOn: "2026-11-02"
        }
      ]
    ],
    ["is not marked where marks of decisions are switched off", { replacedDecisionMarks: false }, undefined],
    ["is not marked in a run that marks no replaced value", { replacedMarks: false }, undefined]
  ])("%s", async (_what, switches, marks) => {
    const bench = await seededBench()
    append(bench, [LATER])
    await deriveQueued(bench)
    foundTopic(bench.db, { id: TOPIC, createdAt: DESIGN_DOCUMENT.occurredAt })
    decideOn(bench, {
      topicId: TOPIC,
      event: DESIGN_DOCUMENT,
      words: DESIGN_SAYS,
      at: DESIGN_DOCUMENT.occurredAt,
      valueKey: "number:3",
      question: QUESTION_KEPT
    })
    decideOn(bench, {
      topicId: TOPIC,
      event: LATER,
      words: "cap webhook retries at 5",
      at: LATER.occurredAt,
      valueKey: "number:5",
      question: QUESTION_KEPT
    })
    recomputeKey(bench.db, { subjectId: TOPIC, predicate: "decision" }, new Date(NOW).toISOString())
    const run = followUpOver(bench, switches)
    run.runner.reply(...asking([searchCall("call-1", "design")], NO_NEW_ROUND_FROM_MS))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.progress.pack?.excerpts.map(({ chunk, superseded }) => [chunk.title, superseded])).toEqual([
      [KICKOFF_TITLE, undefined],
      [DESIGN_TITLE, marks]
    ])
  })
})

describe("a deeper search when something it was sent is deleted while it runs", () => {
  const SOURCE_STALE = { state: "not_recorded", reason: "source_stale" }
  const KICKOFF = { accountId: ACCOUNT, source: KICKOFF_MESSAGE.source, objectId: KICKOFF_MESSAGE.objectId }
  const DESIGN = { accountId: ACCOUNT, source: DESIGN_DOCUMENT.source, objectId: DESIGN_DOCUMENT.objectId }
  /** When the deletions here happened at their sources: the moment the questions are asked. */
  const DELETED_AT = new Date(NOW).toISOString()

  /** Called as the run's first turn is asked for: after any look before that turn, and before anything of it comes back. */
  function atTheFirstTurn(act: () => void): (role: string) => void {
    let turns = 0
    return (role) => {
      if (role === "answer.deep" && ++turns === 1) act()
    }
  }

  /** A topic's record cited as the kick-off's chunk that rests on the design document alone, which no span of that chunk names. */
  function onTheDesign(kickoff: ChunkRow): TopicRecord {
    return {
      chunk: kickoff,
      lines: [
        { text: "decision (gdrive), written 2026-10-10, the latest read: The cap on webhook retries is 3", at: "2026-10-10", ownTime: true }
      ],
      topicId: "topic-made-up",
      objects: [DESIGN],
      visibility: "public"
    }
  }

  /** The kick-off message deleted at its source, then written there again, both as the bench receives them now. */
  function deleteAndWriteAgain(bench: Bench): void {
    const again = "2026-12-04T14:59:00.000Z"
    append(bench, [
      removal("tombstone", KICKOFF_MESSAGE, "2026-12-04T14:58:00.000Z"),
      { ...KICKOFF_MESSAGE, sourceVersion: again, occurredAt: again }
    ])
  }

  test("does not send a turn begun after the item a first-pack mark names was deleted", async () => {
    const bench = await statedBench(STATING_MESSAGE, [OWNER_ISSUE, KICKOFF_MESSAGE, DESIGN_DOCUMENT])
    const first = buildEvidencePack([stored(bench, STATING_TITLE)], undefined, undefined, supersededOf(upToDateAfter(bench).seams))
    const run = followUpOver(bench, {
      first,
      onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", trackedTicket(1), DELETED_AT)]))
    })
    run.runner.reply(...asking([searchCall("call-1", "owner")], NO_NEW_ROUND_FROM_MS))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(first.excerpts.map(({ superseded }) => superseded)).toMatchObject([[{ object: TRACKED_TICKET }]])
    expect(run.turns()).toHaveLength(1)
    expect(run.told).not.toContain("state generating")
  })

  test("does not send a turn begun after an excerpt's own object was deleted", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", KICKOFF_MESSAGE, DELETED_AT)])) })
    run.runner.reply(...asking([searchCall("call-1", "design")], NO_NEW_ROUND_FROM_MS))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.turns()).toHaveLength(1)
    expect(run.told).not.toContain("state generating")
  })

  // The model writes its search words from what it read: here the kick-off's, in a turn asked for before the deletion.
  test("sends the embedding model no search words of a turn during which an excerpt's own object was deleted", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", KICKOFF_MESSAGE, DELETED_AT)])) })
    run.runner.reply(...asking([searchCall("call-1", "Maya Okafor is leading the billing migration")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.requests).toEqual([])
    expect(run.steps).toEqual([])
    expect(run.turns()).toHaveLength(1)
  })

  test("does not send its answer turn once an excerpt's own object was deleted while its last round ran", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { onStep: () => void append(bench, [removal("tombstone", KICKOFF_MESSAGE, DELETED_AT)]) })
    run.runner.reply(...asking([searchCall("call-1", "design")], NO_NEW_ROUND_FROM_MS))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.steps).toEqual([{ round: 1, tool: "search", say: "design", found: 1 }])
    expect(run.turns()).toHaveLength(1)
    expect(run.told).not.toContain("state generating")
  })

  test("sends no turn at all when an object of the fast path's excerpts was deleted before it starts", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    append(bench, [removal("tombstone", KICKOFF_MESSAGE, DELETED_AT)])

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.turns()).toEqual([])
    expect(run.told).toEqual([])
  })

  test("ends before its next turn when an object behind a topic's record it was sent is deleted", async () => {
    const bench = await seededBench()
    const kickoff = stored(bench, KICKOFF_TITLE)
    const first = buildEvidencePack([kickoff], undefined, () => [onTheDesign(kickoff)])
    const run = followUpOver(bench, {
      first,
      onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", DESIGN_DOCUMENT, DELETED_AT)]))
    })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(kickoff.spans.map(({ objectId }) => objectId)).not.toContain(DESIGN.objectId)
    expect(first.excerpts.map(({ objects }) => objects)).toEqual([undefined, [DESIGN]])
    expect(run.turns()).toHaveLength(1)
  })

  // The turn answers with no call, after the look before it: the line that cites the record is read as the deletion left things.
  test("puts no line of a turn's reply to its check once an object behind a topic's record it was sent was deleted during the turn", async () => {
    const bench = await seededBench()
    const kickoff = stored(bench, KICKOFF_TITLE)
    const run = followUpOver(bench, {
      first: buildEvidencePack([kickoff], undefined, () => [onTheDesign(kickoff)]),
      onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", DESIGN_DOCUMENT, DELETED_AT)]))
    })
    run.runner.reply(...replyOf("The cap on webhook retries is 3 [E2]"))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.runner.callsTo("classify")).toEqual([])
    expect(run.handed).toEqual([])
    expect(run.progress.droppedStale).toBe(1)
  })

  // No turn of its own is sent the brief, but the answer goes with all the fast path's model was sent: here the issue the brief links.
  test("ends before its next turn when an object of the meeting's brief the fast path's model was given is deleted", async () => {
    const bench = await seededBench()
    const owner = { accountId: ACCOUNT, source: OWNER_ISSUE.source, objectId: OWNER_ISSUE.objectId }
    const brief: MeetingBrief = {
      title: "ENG-101 review",
      people: [],
      others: 0,
      links: [{ type: "issue", label: "ENG-101", title: "Migrate billing to the new ledger service" }],
      objects: [owner]
    }
    const run = followUpOver(bench, {
      brief,
      onCall: atTheFirstTurn(() => append(bench, [removal("tombstone", OWNER_ISSUE, DELETED_AT)]))
    })
    run.runner.reply(...asking([searchCall("call-1", "design")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(sentObjects({ pack: run.progress.pack, brief: null })).not.toContainEqual(owner)
    expect(run.turns()).toHaveLength(1)
  })

  test("ends before its next turn when an object only its own search showed is deleted", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, {
      onStep: () => void append(bench, [removal("tombstone", DESIGN_DOCUMENT, DELETED_AT)])
    })
    run.runner.reply(...asking([searchCall("call-1", "design")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.steps).toEqual([{ round: 1, tool: "search", say: "design", found: 1 }])
    expect(run.turns()).toHaveLength(1)
  })

  test("ends before its next turn when the account of an excerpt is on its way out", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { onCall: atTheFirstTurn(() => setAccountStatus(bench.db, ACCOUNT, "disconnected")) })
    run.runner.reply(...asking([searchCall("call-1", "budget")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    expect(run.requests).toEqual([])
    expect(run.steps).toEqual([])
    expect(run.turns()).toHaveLength(1)
    expect(run.told).not.toContain("state generating")
  })

  test("ends before its next turn when an object was deleted and written again at the moment the question was asked", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench, { onCall: atTheFirstTurn(() => deleteAndWriteAgain(bench)) })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))

    expect(await run.start()).toEqual(SOURCE_STALE)

    // Written again, it is live: only the deletion's receipt, in the question's own millisecond, tells of it.
    expect(isErased(bench.db, KICKOFF)).toBe(false)
    expect(run.turns()).toHaveLength(1)
  })

  // Out of sight is not deleted: the answer keeps its text for such an object, so the run asks its next turn.
  test("goes on when an object behind a topic's record it was sent goes out of sight", async () => {
    const bench = await seededBench()
    const kickoff = stored(bench, KICKOFF_TITLE)
    const run = followUpOver(bench, {
      first: buildEvidencePack([kickoff], undefined, () => [onTheDesign(kickoff)]),
      onCall: atTheFirstTurn(() => append(bench, [removal("absent", DESIGN_DOCUMENT, DELETED_AT)]))
    })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.turns()).toHaveLength(2)
  })

  test("goes on when the object was deleted and written again one millisecond before the question was asked", async () => {
    const bench = await seededBench()
    deleteAndWriteAgain(bench)
    await deriveQueued(bench)
    bench.clock.advance(1)
    // The kick-off as it was cut again, and asked about from the next millisecond on.
    const run = followUpOver(bench, { first: buildEvidencePack([stored(bench, KICKOFF_TITLE)]) })
    run.runner.reply(...asking([searchCall("call-1", "owner")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    expect(run.turns()).toHaveLength(2)
  })
})

describe("the read record and the objects of a deeper search", () => {
  test("hold every chunk a round showed before its next turn is asked for", async () => {
    const bench = await seededBench()
    let turns = 0
    let atTheSecondTurn: unknown[] = []
    const run = followUpOver(bench, {
      onCall(role) {
        if (role === "answer.deep" && ++turns === 2) atTheSecondTurn = reads(bench)
      }
    })
    run.runner.reply(...asking([searchCall("call-1", "owner"), searchCall("call-2", "design")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    await run.start()

    expect(atTheSecondTurn).toEqual(readRows([chunkTitled(bench.db, OWNER_TITLE), chunkTitled(bench.db, DESIGN_TITLE)]))
  })

  test("hold what a round cut by a stale hit showed before it, and the answer ends as one whose source changed", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    append(bench, [REWRITTEN_DESIGN])
    const calls = [searchCall("call-1", "owner"), searchCall("call-2", "budget"), searchCall("call-3", "design")]
    run.runner.reply(...asking(calls))

    expect(await run.start()).toEqual({ state: "not_recorded", reason: "source_stale" })

    const [kickoff, owner] = [chunkTitled(bench.db, KICKOFF_TITLE), chunkTitled(bench.db, OWNER_TITLE)]
    expect(run.progress.pack?.excerpts.map(({ chunk }) => chunk.id)).toEqual([kickoff, owner])
    expect(reads(bench)).toEqual(readRows([owner]))
    expect(run.steps.map(({ say }) => say)).toEqual(["owner", "budget"])
    expect(run.turns()).toHaveLength(1)
  })
})

describe("a look-up of a deeper search in an item's record", () => {
  test("brings the item up to date through the seam the run was given, once, and shows its model what held on the day it asked for", async () => {
    const bench = await seededBench()
    append(bench, [trackedTicket(0), trackedTicket(1), trackedTicket(3)])
    await deriveQueued(bench)
    const broughtUpToDate: string[] = []
    const upToDate = upToDateOn(bench)
    const run = followUpOver(bench, {
      bringUpToDate(subjectId) {
        broughtUpToDate.push(subjectId)
        upToDate(subjectId)
      }
    })
    run.runner.reply(...asking([timelineCall("call-1", "ENG-142", "owner", "2026-12-01")]))
    run.runner.reply(...replyOf("NOT_RECORDED"))

    expect(await run.start()).toEqual(MODEL_SAID_SO)

    const view = run.progress.pack?.excerpts[1]
    if (view === undefined) throw new Error("the look-up showed no excerpt")
    expect(view).toMatchObject({
      n: 2,
      label: `source: linear · record of the issue: ${TRACKED_TITLE} · looked up for: 2026-12-01 in the user's time zone · visibility: public`,
      text: "owner: Maya Okafor, from when it was made until 2026-12-01\nowner: Theo Brandt, from 2026-12-01, holds today"
    })
    expect(run.turns()[1]?.toolRounds?.[0]?.results).toEqual([
      {
        callId: "call-1",
        text: `${wrapExcerpts([view])}\n1 new excerpt. It holds what held at some time on 2026-12-01, a day in the user's time zone. The owner changed during that day: each value it had then is listed, oldest first.`
      }
    ])
    expect(run.steps).toEqual([{ round: 1, tool: "timeline", say: "ENG-142", found: 1 }])
    expect(broughtUpToDate).toEqual([entityIdOf({ accountId: ACCOUNT, source: "linear", objectId: "issue-142" })])
  })
})

describe("a deeper search whose answer is cancelled", () => {
  test("throws the cancellation of a turn under way, and sends nothing more", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    const thinking = pause()
    run.runner.reply(thinking.step, ...asking([searchCall("call-1", "owner")]))

    const running = run.start()
    await thinking.reached
    run.controller.abort()

    await expect(running).rejects.toThrow(new ProviderError("openai", "cancelled"))
    expect([run.turns().length, run.asked]).toEqual([1, []])
  })

  test("throws the cancellation of a round under way, and sends nothing more", async () => {
    const bench = await seededBench()
    let cancel = (): void => {}
    const run = followUpOver(bench, { onSearch: () => cancel() })
    cancel = () => run.controller.abort()
    run.runner.reply(...asking([searchCall("call-1", "owner"), searchCall("call-2", "design")]))

    await expect(run.start()).rejects.toMatchObject({ name: "AbortError" })
    expect([run.turns().length, run.asked.length]).toEqual([1, 1])
  })

  test("throws the cancellation also when the time ran out at the same moment", async () => {
    const bench = await seededBench()
    let cancel = (): void => {}
    const run = followUpOver(bench, { searchMs: HARD_STOP_MS, onSearch: () => cancel() })
    cancel = () => run.controller.abort()
    run.runner.reply(...asking([searchCall("call-1", "owner")]))

    await expect(run.start()).rejects.toMatchObject({ name: "AbortError" })
  })
})

describe("what a deeper search keeps of what it did", () => {
  test("counts its rounds, its calls not run and what its turns used, and keeps its steps in the order they ran", async () => {
    const bench = await seededBench()
    const run = followUpOver(bench)
    run.runner.reply(...asking([searchCall("call-1", "owner"), readCall("call-2", 9)], 0, counted(1_000, 50)))
    run.runner.reply(...asking([searchCall("call-3", "design"), searchCall("call-4", "owner")], 0, counted(2_000, 60)))
    run.runner.reply(said("The cap on webhook retries is 3 [E3]\n"), endedUsing(null))

    expect(await run.start()).toEqual(CITED)

    const trail = [
      { round: 1, tool: "search", say: "owner", found: 1 },
      { round: 2, tool: "search", say: "design", found: 1 }
    ]
    expect(run.slow).toStrictEqual({
      rounds: 2,
      refusedCalls: 2,
      inputTokens: 3_000,
      outputTokens: 110,
      trail,
      startedAt: run.slow.startedAt
    })
    expect(run.steps).toEqual(trail)
    // Its steps are content: whoever started it counts them in the log, and nothing of them is written there.
    expect(run.logger.records).toEqual([])
  })
})
