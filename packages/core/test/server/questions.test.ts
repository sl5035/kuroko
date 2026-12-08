import { describe, expect, test } from "vitest"
import { principalIdOf } from "../../src/ledger/ids"
import { recordPerson } from "../../src/ledger/people"
import type { Candidate, CandidateListener } from "../../src/live/questions/watch"
import { insertAccount, meetingCandidates, meetingLines, writeSettings, type Db, type NameMatch } from "../../src/store/index"
import { eventLoopTurn, liveParts } from "./support"

const CONNECTION = "connection-1"
const QUESTION = "Who owns the heron budget now?"
// A question of the other side that names a person a tracker knows, by the whole name and by the first: one person.
const NAMED = "Has Wren Halloway signed off the heron budget?"
const LATER = "Who approved the heron budget in the end?"
// What the user and the other side say while the switch is off.
const MINE = "My private aside about the salmon payroll."
const THEIRS = "We merged the walrus change on Monday."
const ASIDE = "Before we start, a private matter of the salmon payroll."
const TRACKER = "acct-tracker"
const CREATED = "2026-10-01T09:30:00.000Z"
const ASK_OWNER = JSON.stringify({ verdict: "ask", kind: "owner" })
// What the watch for questions logs, and what the session logs of it.
const WATCH_EVENTS = [
  "candidate",
  "classify_failed",
  "candidate_lookup_failed",
  "candidate_not_recorded",
  "candidate_listener_failed",
  "questions_failed"
]

type Parts = ReturnType<typeof liveParts>

/** Stores Wren Halloway as a tracker's account in use knows her: the store finds her by her whole name, her first name and her handle. */
function storeWren(db: Db): NameMatch {
  insertAccount(db, { id: TRACKER, source: "linear", label: "A made-up tracker", config: {}, status: "connected", createdAt: CREATED })
  const identity = recordPerson(db, {
    accountId: TRACKER,
    source: "linear",
    ref: "user:wren",
    displayName: "Wren Halloway",
    handle: "wren",
    email: null,
    bot: false,
    at: CREATED,
    newest: true
  })
  return { kind: "person", principalId: principalIdOf(identity) }
}

/** Turns the switch on or off, as `kuroko settings set meeting.suggestions` does. */
function setSwitch({ bench }: Parts, value: "off" | "chips"): void {
  writeSettings(bench.db, { "meeting.suggestions": value }, bench.logger)
}

/** The other side says one line and its turn ends at `endMs + 50`, and whatever the model replies at once is taken. */
async function theyAsk({ sessionService }: Parts, text: string, startMs: number, endMs: number): Promise<void> {
  sessionService.session.transcriptEvent(CONNECTION, { type: "final", channel: "system", text, startMs, endMs })
  sessionService.session.transcriptEvent(CONNECTION, { type: "turnEnd", channel: "system", atMs: endMs + 50 })
  await eventLoopTurn()
}

/** The user says one line and their turn ends; the line is stored once the echo filter has held it, well within 3,000 ms. */
async function userSays({ bench, sessionService }: Parts, text: string, startMs: number, endMs: number): Promise<void> {
  sessionService.session.transcriptEvent(CONNECTION, { type: "final", channel: "microphone", text, startMs, endMs })
  sessionService.session.transcriptEvent(CONNECTION, { type: "turnEnd", channel: "microphone", atMs: endMs + 50 })
  bench.clock.advance(3_000)
  await eventLoopTurn()
}

/** The channel of each line the meeting holds, in order. */
function channelsOf({ bench }: Parts, meetingId: string): string[] {
  return meetingLines(bench.db, meetingId).map(({ channel }) => channel)
}

/** The calls the meter kept, by role and by what they were made for. */
function modelCalls({ bench }: Parts): { role: string; purposeRef: string | null }[] {
  return bench.db.all("SELECT role, purpose_ref AS purposeRef FROM model_call ORDER BY rowid")
}

describe("the watch for questions a core builds", () => {
  test("asks no model with the switch as it starts: a question of the other side is neither sent nor recorded, and nothing of it is logged", () => {
    const { bench, sessionService, llms } = liveParts({ modelKeys: ["openai", "anthropic"] })
    const { session } = sessionService
    const { meetingId } = session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    session.transcriptEvent(CONNECTION, { type: "final", channel: "system", text: QUESTION, startMs: 100, endMs: 1_900 })
    session.transcriptEvent(CONNECTION, { type: "turnEnd", channel: "system", atMs: 1_950 })

    expect([llms.openai.requests, llms.anthropic.requests]).toEqual([[], []])
    expect(meetingCandidates(bench.db, meetingId)).toEqual([])
    expect(bench.db.all("SELECT id FROM model_call")).toEqual([])
    expect(bench.logger.records.filter(({ scope, event }) => scope === "live" && WATCH_EVENTS.includes(event))).toEqual([])
    bench.logger.assertNoContent([QUESTION])
  })

  test("asks the classify role once for a question of the other side once the switch is on, under the candidate's id, and its record counts the person the store resolves", async () => {
    const parts = liveParts({ modelKeys: ["openai"] })
    const { bench, sessionService, llms } = parts
    storeWren(bench.db)
    setSwitch(parts, "chips")
    llms.openai.reply([ASK_OWNER])
    const { meetingId } = sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    await theyAsk(parts, NAMED, 100, 1_900)

    const records = meetingCandidates(bench.db, meetingId)
    expect(records).toMatchObject([
      { firstSeq: 1, lastSeq: 1, turnEndMs: 1_950, words: 8, names: 1, outcome: "judged", verdict: "ask", kind: "owner" }
    ])
    expect(modelCalls(parts)).toEqual([{ role: "classify", purposeRef: records[0]?.id }])
    expect(llms.openai.requests.map(({ jsonSchema, messages }) => [jsonSchema?.name, messages])).toEqual([
      ["question_verdict", [{ role: "user", text: `<heard>${NAMED}</heard>` }]]
    ])
    bench.logger.assertNoContent([NAMED, "Wren", "Halloway", "heron"])
  })

  test("stops asking from the next turn once the switch is turned off again", async () => {
    const parts = liveParts({ modelKeys: ["openai"] })
    const { bench, sessionService, llms } = parts
    setSwitch(parts, "chips")
    llms.openai.replyAlways([ASK_OWNER])
    const { meetingId } = sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    await theyAsk(parts, QUESTION, 100, 1_900)
    setSwitch(parts, "off")
    await theyAsk(parts, LATER, 3_000, 4_800)

    expect(llms.openai.requests).toHaveLength(1)
    expect(meetingCandidates(bench.db, meetingId).map(({ turnEndMs, outcome }) => [turnEndMs, outcome])).toEqual([[1_950, "judged"]])
    expect(modelCalls(parts).map(({ role }) => role)).toEqual(["classify"])
    bench.logger.assertNoContent([QUESTION, LATER])
  })

  test("sends nothing said while the switch was off once it is on: neither a line of the user's nor a turn of the other side's", async () => {
    const parts = liveParts({ modelKeys: ["openai"] })
    const { bench, sessionService, llms } = parts
    llms.openai.replyAlways([ASK_OWNER])
    const { meetingId } = sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    await userSays(parts, MINE, 100, 900)
    await theyAsk(parts, THEIRS, 3_200, 4_000)
    const off = {
      lines: channelsOf(parts, meetingId),
      requests: llms.openai.requests.length,
      records: meetingCandidates(bench.db, meetingId)
    }
    setSwitch(parts, "chips")
    await theyAsk(parts, QUESTION, 60_000, 61_000)

    expect(off).toEqual({ lines: ["microphone", "system"], requests: 0, records: [] })
    expect(llms.openai.requests.map(({ messages }) => messages)).toEqual([[{ role: "user", text: `<heard>${QUESTION}</heard>` }]])
    bench.logger.assertNoContent([MINE, THEIRS, QUESTION])
  })

  test("judges a turn under way as the switch is turned on from its first line stored after, and sends nothing the other side said before", async () => {
    const parts = liveParts({ modelKeys: ["openai"] })
    const { bench, sessionService, llms } = parts
    llms.openai.replyAlways([ASK_OWNER])
    const { meetingId } = sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    sessionService.session.transcriptEvent(CONNECTION, { type: "final", channel: "system", text: ASIDE, startMs: 100, endMs: 900 })
    await eventLoopTurn()
    const off = channelsOf(parts, meetingId)
    setSwitch(parts, "chips")
    await theyAsk(parts, QUESTION, 1_000, 2_000)

    expect(off).toEqual(["system"])
    expect(llms.openai.requests.map(({ messages }) => messages)).toEqual([[{ role: "user", text: `<heard>${QUESTION}</heard>` }]])
    expect(meetingCandidates(bench.db, meetingId)).toMatchObject([{ firstSeq: 2, lastSeq: 2, words: 6, joined: false }])
    bench.logger.assertNoContent([ASIDE, QUESTION])
  })

  test("hands the candidate to the listener it was built with: nominated as its request goes out, and asked once the model finds it asks", async () => {
    const handed: Candidate[] = []
    const told: string[] = []
    const listener: CandidateListener = {
      nominated(candidate) {
        handed.push(candidate)
        told.push(`nominated ${candidate.id}`)
      },
      asked: (candidate, kind) => void told.push(`asked ${candidate.id} ${kind}`)
    }
    const parts = liveParts({ modelKeys: ["openai"], listener })
    const { bench, sessionService, llms } = parts
    const wren = storeWren(bench.db)
    setSwitch(parts, "chips")
    llms.openai.reply([ASK_OWNER])
    const { meetingId } = sessionService.session.start({ connectionId: CONNECTION, keep: true, source: "transcript" })

    await theyAsk(parts, NAMED, 100, 1_900)

    const id = meetingCandidates(bench.db, meetingId)[0]?.id
    expect(told).toEqual([`nominated ${id}`, `asked ${id} owner`])
    expect(handed).toMatchObject([{ id, meetingId, text: NAMED, firstSeq: 1, lastSeq: 1, turnEndMs: 1_950, names: [wren], joined: false }])
    // Its work goes on after the ask, until its deadline.
    expect(handed.map(({ signal }) => signal.aborted)).toEqual([false])
    bench.logger.assertNoContent([NAMED, "Wren", "Halloway", "heron"])
  })
})
