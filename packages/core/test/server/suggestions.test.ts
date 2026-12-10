import type { EventName } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { createBudget } from "../../src/models/budget"
import { CATALOG, costOf } from "../../src/models/catalog"
import { memorySecrets } from "../../src/platform/secrets"
import type { RpcServer } from "../../src/server/rpc"
import { createCoreSuggestions, suggestionHandlers } from "../../src/server/suggestions"
import { insertAnswer, insertMeeting, meetingChips, meetingLines, openDatabase, writeSettings } from "../../src/store/index"
import { openBench, START } from "../ingest/support"
import { checkOf, citationsOf, heldCandidate, lineOf, standInAnswers } from "../live/questions/support"
import { CountingClock } from "../platform/support"
import {
  clockAfter,
  errorOf,
  eventLoopTurn,
  eventOf,
  listeningPeer,
  liveParts,
  ownTestCore,
  type Peer,
  requestOf,
  serveRpc,
  SMALL_WORKSPACE,
  successOf
} from "./support"

const CONNECTION = "connection-1"
const ASK_OWNER = JSON.stringify({ verdict: "ask", kind: "owner" })
const NOT_WAITING = "no answer waits to be shown under that id"
const NONE = { chip: null, paused: false }

/** What the other side asks in its turn n: made-up words that no id, code or field name holds. */
function question(n: number): string {
  return `Who signed off the heron rollout plan for crate ${n}?`
}

/**
 * A core's chips and their methods on a socket, over a bench at 0 ms whose switch is on and whose live meeting's session tells them: a
 * real watch calling every line an ask, stand-in answers numbered in order. `peer` hears each state; the log is checked for what was asked.
 */
async function serveChips() {
  const bench = openBench()
  const answers = standInAnswers(bench.db, bench.clock)
  const relay: { publish: RpcServer["publish"] } = { publish: () => {} }
  const suggestions = createCoreSuggestions({
    ...bench,
    answers,
    budget: createBudget({ ...bench, secrets: memorySecrets(), catalog: CATALOG, costOf }),
    publish: (event, params) => relay.publish(event, params),
    saidTo: () => undefined
  })
  const parts = liveParts({ bench, modelKeys: ["openai"], listener: suggestions, suggestions })
  const { rpc, socketPath } = await serveRpc(suggestionHandlers({ db: bench.db, suggestions }))
  relay.publish = rpc.publish
  writeSettings(bench.db, { "meeting.suggestions": "chips" }, bench.logger)
  parts.llms.openai.replyAlways([ASK_OWNER])
  const peer = await listeningPeer(socketPath, ["suggestion.state"])
  const { meetingId } = parts.sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })
  onTestFinished(() => bench.logger.assertNoContent([1, 2, 3].map(question)))
  return { ...parts, clock: bench.clock, db: bench.db, answers, peer, meetingId }
}

type Chips = Awaited<ReturnType<typeof serveChips>>

/** The other side asks question n, n minutes into the meeting, and its turn ends; the model's ask is taken at once. */
async function theyAsk({ sessionService }: Chips, n: number): Promise<void> {
  const startMs = n * 60_000
  sessionService.session.transcriptEvent(CONNECTION, {
    type: "final",
    channel: "system",
    text: question(n),
    startMs,
    endMs: startMs + 1_800
  })
  sessionService.session.transcriptEvent(CONNECTION, { type: "turnEnd", channel: "system", atMs: startMs + 1_850 })
  await eventLoopTurn()
}

/** Tells the first line of answer n confirmed as it comes, citing an issue of its own: each answer is a topic of its own. */
function confirmFirstLine({ answers }: Chips, n: number): void {
  answers.tell(citationsOf(`answer-${n}`, `issue-${n}`))
  answers.tell(lineOf(`answer-${n}`, 1, "confirmed"))
}

/** The chip of answer n, as a window is shown it. */
function chipOf({ meetingId }: Chips, n: number): { answerId: string; meetingId: string; heard: string } {
  return { answerId: `answer-${n}`, meetingId, heard: question(n) }
}

/** Moves the clock to `ms` on the monotonic clock, letting whatever was due go on first. */
async function reach({ clock }: Chips, ms: number): Promise<void> {
  await clock.turn()
  clock.advance(ms - clock.monotonic())
}

/** Calls a method and returns what arrives up to its answer, which comes last: the events the call set off arrive before it. */
async function called(peer: Peer, id: number, method: string, params: object): Promise<unknown[]> {
  peer.sendJson(requestOf(id, method, params))
  const arrived = [await peer.nextJson()]
  while (!isAnswerTo(arrived.at(-1), id)) arrived.push(await peer.nextJson())
  return arrived
}

function isAnswerTo(message: unknown, id: number): boolean {
  return typeof message === "object" && message !== null && "id" in message && message.id === id
}

describe("suggestion.get", () => {
  test("answers with no chip and no pause while nothing shows or the switch is off, and with the chip once one does", async () => {
    const chips = await serveChips()
    const { peer, bench } = chips

    const before = await called(peer, 1, "suggestion.get", {})
    await theyAsk(chips, 1)
    const prepared = await called(peer, 2, "suggestion.get", {})
    confirmFirstLine(chips, 1)
    const told = await peer.nextJson()
    const shown = await called(peer, 3, "suggestion.get", {})
    writeSettings(bench.db, { "meeting.suggestions": "off" }, bench.logger)
    const off = await called(peer, 4, "suggestion.get", {})
    writeSettings(bench.db, { "meeting.suggestions": "chips" }, bench.logger)
    const on = await called(peer, 5, "suggestion.get", {})

    const chip = { chip: chipOf(chips, 1), paused: false }
    expect(chips.answers.calls).toEqual(["prepare answer-1 at 0"])
    expect([before, prepared]).toEqual([[successOf(1, NONE)], [successOf(2, NONE)]])
    expect(told).toEqual(eventOf("suggestion.state", chip))
    expect([shown, off, on]).toEqual([[successOf(3, chip)], [successOf(4, NONE)], [successOf(5, chip)]])
  })
})

describe("suggestion.state", () => {
  test("is told at each change of the chip or of the pause, as suggestion.get then answers", async () => {
    const chips = await serveChips()
    const { peer } = chips
    // What arrives up to the answer to each call, in order: the states told since the call before come first.
    const arrived: unknown[][] = []
    let id = 0
    async function call(method: string, params: object = {}): Promise<void> {
      id += 1
      arrived.push(await called(peer, id, method, params))
    }

    await theyAsk(chips, 1)
    confirmFirstLine(chips, 1)
    await call("suggestion.get")
    await call("suggestion.dismiss", { answerId: "answer-1" })
    await call("suggestion.get")
    await reach(chips, 30_000)
    await theyAsk(chips, 2)
    confirmFirstLine(chips, 2)
    await call("suggestion.get")
    await reach(chips, 75_000)
    await call("suggestion.get")
    await theyAsk(chips, 3)
    confirmFirstLine(chips, 3)
    await call("suggestion.get")
    await call("suggestion.dismiss", { answerId: "answer-3" })
    await call("suggestion.get")
    await reach(chips, 675_000)
    await call("suggestion.get")

    const shown = (n: number): object => ({ chip: chipOf(chips, n), paused: false })
    // The third chip in a row dismissed or left to expire pauses chips.
    const paused = { chip: null, paused: true }
    expect(arrived).toEqual([
      [eventOf("suggestion.state", shown(1)), successOf(1, shown(1))],
      [eventOf("suggestion.state", NONE), successOf(2, {})],
      [successOf(3, NONE)],
      [eventOf("suggestion.state", shown(2)), successOf(4, shown(2))],
      [eventOf("suggestion.state", NONE), successOf(5, NONE)],
      [eventOf("suggestion.state", shown(3)), successOf(6, shown(3))],
      [eventOf("suggestion.state", paused), successOf(7, {})],
      [successOf(8, paused)],
      [eventOf("suggestion.state", NONE), successOf(9, NONE)]
    ])
  })
})

describe("suggestion.open", () => {
  test("shows the chip's answer and answers {}, answers {} and changes nothing for an answer shown already, and refuses not_found an id no answer has, a hidden answer of another meeting and one no chip offered", async () => {
    const chips = await serveChips()
    const { peer, answers, db, meetingId } = chips
    await theyAsk(chips, 1)
    confirmFirstLine(chips, 1)
    await peer.nextJson()
    // An answer whose first line its check did not confirm, and an answer prepared in another meeting.
    await theyAsk(chips, 2)
    answers.tell(lineOf("answer-2", 1, "checking"))
    answers.tell(checkOf("answer-2", 1, "not_confirmed"))
    insertMeeting(db, { id: "meeting-elsewhere", title: null, startedAt: "2026-10-10T08:00:00.000Z", keep: true })
    const askedAt = "2026-10-10T08:30:00.000Z"
    insertAnswer(db, {
      id: "answer-elsewhere",
      meetingId: "meeting-elsewhere",
      askedAt,
      trigger: "suggested",
      question: question(3),
      promptVersion: "made-up-prompt-1"
    })

    const opened = await called(peer, 1, "suggestion.open", { answerId: "answer-1" })
    const again = await called(peer, 2, "suggestion.open", { answerId: "answer-1" })
    const refused = [
      await called(peer, 3, "suggestion.open", { answerId: "made-up-answer" }),
      await called(peer, 4, "suggestion.open", { answerId: "answer-elsewhere" }),
      await called(peer, 5, "suggestion.open", { answerId: "answer-2" })
    ]

    expect(opened).toEqual([eventOf("suggestion.state", NONE), successOf(1, {})])
    expect(again).toEqual([successOf(2, {})])
    expect(refused).toEqual([3, 4, 5].map((call) => [errorOf(call, "not_found", NOT_WAITING)]))
    expect(answers.calls.filter((call) => call.startsWith("reveal"))).toEqual(["reveal answer-1 at 0"])
    expect(meetingChips(db, meetingId).map(({ answerId, chip }) => [answerId, chip])).toEqual([
      ["answer-1", "opened"],
      ["answer-2", "not_confirmed"]
    ])
  })
})

describe("suggestion.dismiss", () => {
  test("answers {} for the chip's answer, which goes, and for an id no chip shows, which changes nothing", async () => {
    const chips = await serveChips()
    const { peer, db, meetingId } = chips
    await theyAsk(chips, 1)
    confirmFirstLine(chips, 1)
    await peer.nextJson()

    const dismissed = await called(peer, 1, "suggestion.dismiss", { answerId: "answer-1" })
    const gone = await called(peer, 2, "suggestion.dismiss", { answerId: "answer-1" })
    const unknown = await called(peer, 3, "suggestion.dismiss", { answerId: "made-up-answer" })

    expect(dismissed).toEqual([eventOf("suggestion.state", NONE), successOf(1, {})])
    expect([gone, unknown]).toEqual([[successOf(2, {})], [successOf(3, {})]])
    expect(meetingChips(db, meetingId).map(({ answerId, chip }) => [answerId, chip])).toEqual([["answer-1", "dismissed"]])
  })
})

describe("the session of a core", () => {
  test("tells the chips each word of the microphone that is no echo, in progress and finished, and none of the system channel's or of an echo", () => {
    const { bench, sessionService, chipsTold } = liveParts()
    const { session } = sessionService
    const { meetingId } = session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })
    const userSpoke = (): string[] => chipsTold.filter((call) => call.startsWith("userSpoke"))

    // The other side's words, in progress and finished, and the same words coming back through the microphone.
    session.transcriptEvent(CONNECTION, { type: "partial", channel: "system", text: "Who signed off the", startMs: 5_000, endMs: 7_000 })
    session.transcriptEvent(CONNECTION, { type: "final", channel: "system", text: question(1), startMs: 5_000, endMs: 9_400 })
    session.transcriptEvent(CONNECTION, {
      type: "partial",
      channel: "microphone",
      text: "who signed off the heron",
      startMs: 5_100,
      endMs: 8_000
    })
    session.transcriptEvent(CONNECTION, {
      type: "final",
      channel: "microphone",
      text: "who signed off the heron rollout plan",
      startMs: 5_100,
      endMs: 9_500
    })
    bench.clock.advance(3_000)
    const ofTheirs = userSpoke()
    // The user's own words, in progress and then finished: the line is told once the echo filter has held it.
    session.transcriptEvent(CONNECTION, { type: "partial", channel: "microphone", text: "I can take that", startMs: 20_000, endMs: 21_000 })
    session.transcriptEvent(CONNECTION, {
      type: "final",
      channel: "microphone",
      text: "I can take that on Friday",
      startMs: 20_000,
      endMs: 22_000
    })
    const whileHeld = userSpoke()
    bench.clock.advance(3_000)

    expect(meetingLines(bench.db, meetingId).map(({ channel, echo }) => [channel, echo])).toEqual([
      ["system", false],
      ["microphone", true],
      ["microphone", false]
    ])
    expect(ofTheirs).toEqual([])
    expect(whileHeld).toEqual([`userSpoke ${meetingId}`])
    expect(userSpoke()).toEqual([`userSpoke ${meetingId}`, `userSpoke ${meetingId}`])
  })

  test("tells the chips each change of its state", async () => {
    const { sessionService, chipsTold } = liveParts()
    const { session } = sessionService

    const { meetingId } = session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })
    session.pause()
    session.resume()
    await session.finish()

    const states = ["starting", "live", "paused", "live", "finishing", "idle"]
    expect(chipsTold).toEqual(states.map((state) => `sessionChanged ${meetingId} ${state}`))
  })
})

describe("the chips of a core that stops", () => {
  test("let go of every timer they set, the end of a pause among them, and tell nothing after", async () => {
    const clock = new CountingClock(START)
    const bench = openBench(clock)
    insertMeeting(bench.db, { id: "meeting-1", title: null, startedAt: "2026-10-10T09:00:00.000Z", keep: true })
    writeSettings(bench.db, { "meeting.suggestions": "chips" }, bench.logger)
    const answers = standInAnswers(bench.db, clock)
    const told: unknown[] = []
    const suggestions = createCoreSuggestions({
      ...bench,
      answers,
      budget: createBudget({ ...bench, secrets: memorySecrets(), catalog: CATALOG, costOf }),
      publish: (_event, params) => void told.push(params),
      saidTo: () => undefined
    })
    suggestions.sessionChanged("meeting-1", "live")
    for (const n of [1, 2, 3]) {
      clock.advance((n - 1) * 30_000 - clock.monotonic())
      const { candidate } = heldCandidate({ id: `candidate-${n}`, meetingId: "meeting-1", text: question(n), heardAt: clock.monotonic() })
      suggestions.nominated(candidate)
      suggestions.asked(candidate, "owner")
      answers.tell(citationsOf(`answer-${n}`, `issue-${n}`))
      answers.tell(lineOf(`answer-${n}`, 1, "confirmed"))
      suggestions.dismiss(`answer-${n}`)
    }
    const paused = { told: told.at(-1), timers: clock.pendingTimers }

    suggestions.stop()
    await clock.turn()
    clock.advance(600_000)

    expect(paused).toEqual({ told: { chip: null, paused: true }, timers: 1 })
    expect(clock.pendingTimers).toBe(0)
    expect(told).toHaveLength(6)
  })
})

describe("a whole core with chips on", () => {
  const KEY = "made-up-openai-key-0123456789"
  const QUESTION = "Who owns the billing migration now?"
  // What a client would hear of an answer or of a chip.
  const HEARD: EventName[] = ["answer.state", "answer.citations", "answer.line", "answer.check", "answer.done", "suggestion.state"]

  test("prepares an answer for a question the classifier calls an ask, tells no client of it nor lets one read it, and erases it unshown as the meeting is finished", async () => {
    const secrets = memorySecrets({ "openai.apiKey": KEY })
    const { core, client, platform, providers } = await ownTestCore({ devMethods: true, clock: clockAfter(SMALL_WORKSPACE), secrets })
    const db = openDatabase({ file: core.paths.dbFile, vecExtensionPath: null, logger: platform.logger })
    onTestFinished(() => db.close())
    onTestFinished(() => platform.logger.assertNoContent([QUESTION]))
    await client.call("dev.seed", { path: SMALL_WORKSPACE })
    await client.call("settings.set", { changes: { "meeting.suggestions": "chips" } })
    // The answer's model is still replying when the meeting ends.
    providers.openai.replyAlways((request) => (request.jsonSchema?.name === "question_verdict" ? [ASK_OWNER] : [{ pauseMs: 60_000 }]))
    const heard: string[] = []
    for (const event of HEARD) client.on(event, () => void heard.push(event))
    await client.subscribe(HEARD)

    const { meetingId } = await client.call("session.start", { source: "transcript" })
    await client.call("session.transcriptEvent", { kind: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_900 })
    await client.call("session.transcriptEvent", { kind: "turnEnd", channel: "system", text: "", startMs: 1_900, endMs: 1_900 })
    while (!providers.openai.requests.some(({ jsonSchema }) => jsonSchema?.name !== "question_verdict")) await client.call("health", {})
    const prepared = db.all<{ id: string; trigger: string; shownAt: string | null }>("SELECT id, trigger, shown_at AS shownAt FROM answer")
    const [answerId = "none"] = prepared.map(({ id }) => id)
    const noted = meetingChips(db, meetingId)
    const read = client.call("answer.get", { answerId })
    await expect(read).rejects.toMatchObject({ code: "not_found" })
    await client.call("session.finish", {})
    await client.call("health", {})

    expect(prepared).toEqual([{ id: answerId, trigger: "suggested", shownAt: null }])
    expect(noted).toEqual([{ candidateId: expect.any(String), answerId, chip: null, chipMs: null }])
    expect(db.all("SELECT id FROM answer")).toEqual([])
    expect(meetingChips(db, meetingId)).toEqual([{ candidateId: noted[0]?.candidateId, answerId: null, chip: "ended", chipMs: null }])
    expect(db.all("SELECT kind FROM job WHERE kind = 'truncate-log'")).toEqual([{ kind: "truncate-log" }])
    expect(heard).toEqual([])
  })
})
