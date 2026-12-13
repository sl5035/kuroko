import fs from "node:fs"
import path from "node:path"
import type { EventParams, MethodResult } from "@kuroko/protocol"
import { describe, expect, onTestFinished, test } from "vitest"
import { timelineSummary } from "../../src/answer/prompts/slow"
import type { LlmRequest } from "../../src/models/types"
import { memorySecrets } from "../../src/platform/secrets"
import { openDatabase, type Db } from "../../src/store/index"
import { confirming, type ReplyStep, type ScriptedReply, type TestCore } from "../../src/testing/index"
import { document, issue, removal } from "../ingest/support"
import { ownTempHome } from "../platform/support"
import { clockAfter, eventLoopTurn, ownTestCore, SMALL_WORKSPACE } from "../server/support"

type LookingUpCore = Awaited<ReturnType<typeof lookingUpCore>>
type StoredLine = MethodResult<"answer.get">["lines"][number]

const KEY = "made-up-openai-key-0123456789"
const CHUNKS = 34
// It names no key: asked of one key's owner, a plain question is answered from the record alone and never searches further.
const QUESTION = "Who owned the billing migration on Oct 5?"
// A question of another item, whose first search sends nothing that names the ticket: a look-up is then the answer's only tie to it.
const ELSEWHERE = "Who owned the invoice PDF export on Oct 5?"
// Notes that each hold that question's words, more than the hundred hits a first search opens: its excerpts are these notes alone.
const EXPORT_NOTES = Array.from({ length: 110 }, (_, n) =>
  document(`document:export-note-${n}`, { title: `Export note ${n}`, text: "Who owned the invoice PDF export is not written down yet." })
)
// The fast path's model finds that the first search's excerpts do not answer, and that a deeper search might.
const NEEDS_DEEP: ReplyStep[] = ["NEEDS_DEEP\n"]
const NOT_RECORDED: ReplyStep[] = ["NOT_RECORDED\n"]
const TICKET = "ENG-101"
const TICKET_TITLE = "ENG-101 Migrate billing to the new ledger service"
const TICKET_OBJECT = "issue:ENG-101"
// The ticket's owners as its record says them, in UTC days: it passed from one to the other at 10:05 UTC on 2026-10-10.
const MAYA = "owner: Maya Okafor, from when it was made until 2026-10-10"
const THEO = "owner: Theo Brandt, from 2026-10-10, holds today"
// Eleven hours behind UTC: there the ticket was made on the evening of 2026-09-30, and handed over late on 2026-10-09.
const PAGO_PAGO = "Pacific/Pago_Pago"
// What the answer's trail keeps of a look-up that showed the record.
const LOOKED_UP = { round: 1, tool: "timeline", say: TICKET, found: 1 }

/**
 * A whole core that holds a key and has loaded a workspace, every chunk of it embedded, with the scripted stand-in as its models,
 * on a clock just after the small workspace's end whose calendar is read in `zone`, UTC when omitted.
 */
async function lookingUpCore(zone?: string, workspace: string = SMALL_WORKSPACE, chunks: number = CHUNKS) {
  const clock = clockAfter(SMALL_WORKSPACE, zone)
  const testCore = await ownTestCore({ devMethods: true, clock, secrets: memorySecrets({ "openai.apiKey": KEY }) })
  const ends = new Map<string, EventParams<"answer.done">>()
  testCore.client.on("answer.done", (params) => void ends.set(params.answerId, params))
  await testCore.client.subscribe(["answer.done"])
  await testCore.client.call("dev.seed", { path: workspace })
  const core = { ...testCore, llm: testCore.providers.openai, ends }
  // A check points at every segment a line cites, and code holds it to them: only a line they bear out ends confirmed.
  core.llm.checkReplyAlways(confirming)
  await until(core, async () => (await core.client.call("health", {})).vectors.embedded === chunks)
  return core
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

/** Types the question, whose fast reply asks for a deeper search of these turns, and returns its id once its end has been told. */
async function ask(core: LookingUpCore, ...turns: ScriptedReply[]): Promise<string> {
  return askAbout(core, QUESTION, ...turns)
}

/** Types a question, whose fast reply asks for a deeper search of these turns, and returns its id once its end has been told. */
async function askAbout(core: LookingUpCore, question: string, ...turns: ScriptedReply[]): Promise<string> {
  core.llm.reply(NEEDS_DEEP)
  for (const turn of turns) core.llm.reply(turn)
  const { answerId } = await core.client.call("answer.ask", { question })
  await until(core, () => core.ends.has(answerId))
  return answerId
}

/** A turn that looks up who owned the ticket on a day. */
function lookingUp(day: string): ReplyStep[] {
  return [{ call: { id: "call-1", name: "timeline", input: { about: TICKET, fact: "owner", on: day } } }]
}

/** A turn that answers one line citing what the look-up showed, under the number its result gave it. */
function citingTheView(line: string): ScriptedReply {
  return (request) => [`${line} [E${viewIn(request)}]\n`]
}

/** The first request the stand-in was sent: the fast path's. */
function firstRequest({ llm }: LookingUpCore): LlmRequest {
  const [request] = llm.requests
  if (request === undefined) throw new Error("the stand-in was sent no request")
  return request
}

/** The turns of the deeper search the stand-in was sent, in order: the requests that offer its tools. */
function deepTurns({ llm }: LookingUpCore): LlmRequest[] {
  return llm.requests.filter((request) => request.tools !== undefined)
}

/** What a turn was sent for the look-up its first round ran: the round's one result. */
function resultOf(turn: LlmRequest | undefined): string {
  return turn?.toolRounds?.[0]?.results[0]?.text ?? ""
}

/** The number the look-up's result gave the record it showed: the number a reply cites it by. */
function viewIn(turn: LlmRequest | undefined): number {
  const number = /^\[E(\d+)\] /m.exec(resultOf(turn))?.[1]
  if (number === undefined) throw new Error("the look-up showed no excerpt")
  return Number(number)
}

/** What the look-up's result holds: the lines of the evidence it showed, its label line first, and the sentences after them. */
function lookedUp(turn: LlmRequest | undefined): { evidence: string[]; said: string } {
  const lines = resultOf(turn).split("\n")
  const closing = lines.indexOf("</evidence>")
  if (closing === -1) return { evidence: [], said: lines.join("\n") }
  return { evidence: lines.slice(lines.indexOf("<evidence>") + 1, closing), said: lines.slice(closing + 1).join("\n") }
}

/** The label line of the ticket's record looked up for a day, under its number. */
function viewLabel(n: number, day: string): string {
  return `[E${n}] source: linear · record of the issue: ${TICKET_TITLE} · looked up for: ${day} in the user's time zone · visibility: public`
}

/** The answer's one line as the store keeps it once its check has confirmed it: a headline that cites one excerpt. */
function confirmedLine(text: string, n: number): StoredLine {
  return {
    n: 1,
    kind: "headline",
    text,
    citations: [n],
    screenOnly: false,
    general: false,
    meeting: false,
    state: "confirmed",
    reason: "supported",
    confirmed: true
  }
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

/** The fields of the answer's timing line. */
function timingOf(core: LookingUpCore, answerId: string): Record<string, unknown> | undefined {
  return core.platform.logger.records.find(
    ({ scope, event, fields }) => scope === "answer" && event === "timing" && fields.answerId === answerId
  )?.fields
}

describe("a deeper search asked who owned the billing migration on a day, through a whole core", () => {
  test("looks up the ticket's owner on that day and is sent the first owner's line alone: a line that names her for that day ends cited and confirmed", async () => {
    const core = await lookingUpCore()
    const line = "Maya Okafor owned ENG-101 on 2026-10-05"

    const answerId = await ask(core, lookingUp("2026-10-05"), citingTheView(line))

    const turn = deepTurns(core)[1]
    const n = viewIn(turn)
    const stored = await core.client.call("answer.get", { answerId })
    expect(lookedUp(turn)).toEqual({
      evidence: [viewLabel(n, "2026-10-05"), MAYA],
      said: timelineSummary({ shown: "new", n, on: "2026-10-05", changed: [] })
    })
    expect(resultOf(turn)).not.toContain("Theo Brandt")
    expect(stored).toMatchObject({ state: "cited", reason: null, trail: [LOOKED_UP] })
    expect(stored.lines).toEqual([confirmedLine(line, n)])
  })

  test("keeps what the look-up alone adds to an answer the first search sent the ticket's own text to: the record's number cited and its chunk read again", async () => {
    const core = await lookingUpCore()
    const db = ownConnection(core)
    let readBeforeTheLookUp: string[] = []
    const lookingUpOnce: ScriptedReply = () => {
      readBeforeTheLookUp = reads(db)
      return lookingUp("2026-10-05")
    }

    const answerId = await ask(core, lookingUpOnce, citingTheView("Maya Okafor owned ENG-101 on 2026-10-05"))

    const first = firstRequest(core)
    const n = viewIn(deepTurns(core)[1])
    // The record is cited as the last chunk of the ticket's own text, cut from its newest version.
    const ticket = db.get<{ id: string }>("SELECT id FROM chunk WHERE title = ? ORDER BY ordinal DESC", TICKET_TITLE)
    const head = db.get<{ latestSeq: number }>(
      "SELECT latest_seq AS latestSeq FROM object_head WHERE source = ? AND object_id = ?",
      "linear",
      TICKET_OBJECT
    )
    expect(first.messages[0]?.text).toContain(`] source: linear · title: ${TICKET_TITLE} · `)
    expect(first.messages[0]?.text).not.toContain("record of the issue")
    expect(readBeforeTheLookUp.filter((chunkId) => chunkId === ticket?.id)).toHaveLength(1)
    expect(reads(db)).toEqual([...readBeforeTheLookUp, ticket?.id])
    expect(db.all("SELECT DISTINCT purpose_ref AS purposeRef FROM read_audit")).toEqual([{ purposeRef: answerId }])
    expect(
      db.all(
        "SELECT n, chunk_id AS chunkId, object_id AS objectId, event_seq AS eventSeq FROM answer_citation WHERE answer_id = ?",
        answerId
      )
    ).toEqual([{ n, chunkId: ticket?.id, objectId: TICKET_OBJECT, eventSeq: head?.latestSeq }])
  })

  test("drops a line that names the later owner for that day by the names it holds, and ends saying that no line held up", async () => {
    const core = await lookingUpCore()

    const answerId = await ask(core, lookingUp("2026-10-05"), citingTheView("Theo Brandt owned ENG-101 on 2026-10-05"))

    expect(await core.client.call("answer.get", { answerId })).toMatchObject({
      state: "not_recorded",
      reason: "unsupported",
      lines: [],
      trail: [LOOKED_UP]
    })
    expect(timingOf(core, answerId)).toMatchObject({ lines: 0, droppedName: 1, droppedNumber: 0, droppedCitation: 0 })
  })

  test("is sent the later owner's line alone for a day after the hand-over: a line that names him for that day ends cited and confirmed", async () => {
    const core = await lookingUpCore()
    const line = "Theo Brandt owned ENG-101 on 2026-10-12"

    const answerId = await ask(core, lookingUp("2026-10-12"), citingTheView(line))

    const turn = deepTurns(core)[1]
    const n = viewIn(turn)
    const stored = await core.client.call("answer.get", { answerId })
    expect(lookedUp(turn).evidence).toEqual([viewLabel(n, "2026-10-12"), THEO])
    expect(stored).toMatchObject({ state: "cited", reason: null, trail: [LOOKED_UP] })
    expect(stored.lines).toEqual([confirmedLine(line, n)])
  })

  test("reads the day on the Mac's calendar: in Pago Pago the hand-over falls on 2026-10-09, whose look-up shows both owners with their lines' UTC days and says the owner changed, and a line that dates the change then ends cited and confirmed", async () => {
    const core = await lookingUpCore(PAGO_PAGO)
    const line = "On 2026-10-09 the owner of ENG-101 changed from Maya Okafor to Theo Brandt"

    const answerId = await ask(core, lookingUp("2026-10-09"), citingTheView(line))

    const turn = deepTurns(core)[1]
    const n = viewIn(turn)
    const stored = await core.client.call("answer.get", { answerId })
    expect(lookedUp(turn)).toEqual({
      evidence: [viewLabel(n, "2026-10-09"), MAYA, THEO],
      said: timelineSummary({ shown: "new", n, on: "2026-10-09", changed: ["owner"] })
    })
    // The stand-in confirms what code lets through: what a real checker makes of a change dated on the user's day, beside lines
    // that date it on the UTC day, is not measured here.
    expect(stored).toMatchObject({ state: "cited", reason: null, trail: [LOOKED_UP] })
    expect(stored.lines).toEqual([confirmedLine(line, n)])
  })

  test("in Pago Pago, is sent the first owner's line for 2026-09-30, the evening the ticket was made there", async () => {
    const core = await lookingUpCore(PAGO_PAGO)

    const answerId = await ask(core, lookingUp("2026-09-30"), NOT_RECORDED)

    const turn = deepTurns(core)[1]
    const n = viewIn(turn)
    expect(lookedUp(turn)).toEqual({
      evidence: [viewLabel(n, "2026-09-30"), MAYA],
      said: timelineSummary({ shown: "new", n, on: "2026-09-30", changed: [] })
    })
    expect((await core.client.call("answer.get", { answerId })).trail).toEqual([LOOKED_UP])
  })

  test("says that 2026-11-07 has not come in Pago Pago, where it is still the 6th, and reads nothing for it, while in UTC the same day shows the owner now", async () => {
    const pagoPago = await lookingUpCore(PAGO_PAGO)
    const utc = await lookingUpCore()
    const db = ownConnection(pagoPago)
    let readBeforeTheLookUp: string[] = []
    const lookingUpOnce: ScriptedReply = () => {
      readBeforeTheLookUp = reads(db)
      return lookingUp("2026-11-07")
    }

    const notCome = await ask(pagoPago, lookingUpOnce, NOT_RECORDED)
    const today = await ask(utc, lookingUp("2026-11-07"), NOT_RECORDED)

    const n = viewIn(deepTurns(utc)[1])
    expect(lookedUp(deepTurns(pagoPago)[1])).toEqual({
      evidence: [],
      said: timelineSummary({ shown: "none", why: "not_come", on: "2026-11-07" })
    })
    expect(reads(db)).toEqual(readBeforeTheLookUp)
    expect((await pagoPago.client.call("answer.get", { answerId: notCome })).trail).toEqual([{ ...LOOKED_UP, found: 0 }])
    expect(lookedUp(deepTurns(utc)[1])).toEqual({
      evidence: [viewLabel(n, "2026-11-07"), THEO],
      said: timelineSummary({ shown: "new", n, on: "2026-11-07", changed: [] })
    })
    expect((await utc.client.call("answer.get", { answerId: today })).trail).toEqual([LOOKED_UP])
  })

  test("is tied to the ticket by the look-up alone when its first search sent nothing that names it, and loses its line and its step once the ticket is deleted at its source, naming the answer once", async () => {
    const workspace = path.join(ownTempHome().home, "workspace")
    fs.cpSync(SMALL_WORKSPACE, workspace, { recursive: true })
    fs.appendFileSync(path.join(workspace, "docs.jsonl"), EXPORT_NOTES.map((note) => `${JSON.stringify(note)}\n`).join(""))
    const core = await lookingUpCore(undefined, workspace, CHUNKS + EXPORT_NOTES.length)
    const db = ownConnection(core)
    const line = "Maya Okafor owned ENG-101 on 2026-10-05"
    const answerId = await askAbout(core, ELSEWHERE, lookingUp("2026-10-05"), citingTheView(line))
    const objects = db.all("SELECT source, object_id AS objectId FROM answer_object WHERE answer_id = ?", answerId)
    const before = await core.client.call("answer.get", { answerId })
    const changes: string[][] = []
    core.client.on("answers.changed", ({ answerIds }) => void changes.push(answerIds))
    await core.client.subscribe(["answers.changed"])
    const deleted = removal("tombstone", issue(TICKET_OBJECT), "2026-11-06T00:00:00.000Z")

    fs.appendFileSync(path.join(workspace, "linear.jsonl"), `${JSON.stringify(deleted)}\n`)
    await core.client.call("dev.seed", { path: workspace })
    const after = await core.client.call("answer.get", { answerId })

    expect(JSON.stringify(firstRequest(core))).not.toContain(TICKET)
    expect(objects).toContainEqual({ source: "linear", objectId: TICKET_OBJECT })
    expect(before).toMatchObject({ state: "cited", trail: [LOOKED_UP] })
    expect(before.lines).toEqual([confirmedLine(line, viewIn(deepTurns(core)[1]))])
    expect(after).toMatchObject({ state: "cited", lines: [], trail: [] })
    expect(changes).toEqual([[answerId]])
  })

  test("writes nothing of the ticket, of its owners or of the day it looked up to the log", async () => {
    const core = await lookingUpCore()

    const answerId = await ask(core, lookingUp("2026-10-05"), citingTheView("Maya Okafor owned ENG-101 on 2026-10-05"))

    expect((await core.client.call("answer.get", { answerId })).trail).toEqual([LOOKED_UP])
    core.platform.logger.assertNoContent([TICKET, "Maya", "Okafor", "Theo", "Brandt", "2026-10-05"])
  })
})
